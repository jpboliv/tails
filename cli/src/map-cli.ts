import { createHash } from "node:crypto";
import {
  closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync, type BigIntStats,
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readHistoryMap, type HistoryMap } from "./history-map.js";
import { setImmediate as yieldToSignals } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { mapSiteFiles } from "./map-site.js";
import { TailsInputError } from "./model.js";
import { serveAndOpen } from "./serve-open.js";
import { toJson } from "./util.js";

/** Resolve existing ancestors too: an output symlink must not lead back into the repo. */
function physicalPath(path: string): string {
  if (existsSync(path)) return realpathSync.native(path);
  // F9: a dangling link has no real path, and writing through it could land anywhere.
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new TailsInputError(`${path} is a symbolic link to a missing path, and tails map does not follow it; remove the link or choose another --out`);
  }
  return join(physicalPath(dirname(path)), basename(path));
}

const MARKER = ".tails-map-site";
const MARKER_TEXT = "tails.map/1 site\n";
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW;
const entry = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const same = (a: BigIntStats | undefined, b: BigIntStats | undefined) => !!a && !!b && a.dev === b.dev && a.ino === b.ino;

function contains(parent: string, child: string): boolean {
  const part = relative(parent, child);
  return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part));
}

function outside(repo: string, path: string, real: string): void {
  if (contains(repo, real) || contains(real, repo)) {
    throw new TailsInputError(`${path}: map output must be outside repository ${repo} and cannot contain it`);
  }
}

/** A writable sticky ancestor (typically /tmp) protects its trusted owners' entries. */
function checkPermissions(out: string): void {
  const uid = process.geteuid?.();
  if (uid === undefined) throw new TailsInputError(`${out}: cannot verify private output permissions on this platform`);
  for (let path = out; ; path = dirname(path)) {
    if (existsSync(path)) {
      const st = statSync(path);
      const foreignOwner = st.uid !== uid && st.uid !== 0;
      const writableByOthers = (st.mode & 0o022) !== 0 || (foreignOwner && (st.mode & 0o200) !== 0);
      if (path === out ? foreignOwner || writableByOthers : writableByOthers && !(st.mode & 0o1000)) {
        const bits = [st.mode & 0o020 && "group-write (0020)", st.mode & 0o002 && "other-write (0002)"].filter(Boolean);
        const fix = bits.length ? `clear ${bits.join(" and ")} with chmod g-w,o-w '${path.replaceAll("'", "'\\''")}' or choose a private --out`
          : `the folder has a different owner${st.mode & 0o200 ? " with owner-write (0200)" : ""}; choose a private --out`;
        throw new TailsInputError(`${path}: another user can modify this output location; ${fix}`);
      }
    }
    if (dirname(path) === path) return;
  }
}

function writeNew(path: string, content: string): void {
  const fd = openSync(path, CREATE, 0o600);
  try { writeFileSync(fd, content); } finally { closeSync(fd); }
}

function readRegular(path: string): string | undefined {
  if (!entry(path)?.isFile()) return undefined;
  const fd = openSync(path, constants.O_RDONLY | NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  try { return fstatSync(fd).isFile() ? readFileSync(fd, "utf8") : undefined; } finally { closeSync(fd); }
}

const objectId = (v: unknown): v is string => typeof v === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);
const count = (v: unknown): boolean => typeof v === "number" && Number.isInteger(v) && v >= 0;
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function mapChange(v: unknown, sha: string): boolean {
  if (!record(v) || typeof v.path !== "string" ||
      v.id !== `${sha}:${v.path}` || typeof v.status !== "string" || typeof v.binary !== "boolean") return false;
  if (!["added", "modified", "deleted", "renamed", "copied", "type-changed"].includes(v.status)) return false;
  const moved = v.status === "renamed" || v.status === "copied";
  if (moved ? typeof v.oldPath !== "string" : Object.hasOwn(v, "oldPath")) return false;
  return v.binary ? !Object.hasOwn(v, "added") && !Object.hasOwn(v, "deleted") : count(v.added) && count(v.deleted);
}

function mapCommit(v: unknown): boolean {
  if (!record(v)) return false;
  const sha = v.sha;
  return objectId(sha) && v.id === sha && Array.isArray(v.parents) && v.parents.every(objectId) &&
    typeof v.author === "string" && typeof v.authorDate === "string" && !Number.isNaN(Date.parse(v.authorDate)) &&
    typeof v.subject === "string" && typeof v.firstParentMissing === "boolean" && Array.isArray(v.changes) &&
    (!v.firstParentMissing || v.changes.length === 0) && v.changes.every((ch) => mapChange(ch, sha));
}

function ownedMap(path: string): boolean {
  const text = readRegular(path);
  if (!text) return false;
  try {
    const m: unknown = JSON.parse(text);
    if (!record(m)) return false;
    if (m.attributes !== undefined) {
      if (!record(m.attributes)) return false;
      const { repository, infoAttributesSha256, localDiffDriversSha256 } = m.attributes;
      if (repository !== undefined && repository !== "unavailable") return false;
      if (![infoAttributesSha256, localDiffDriversSha256].every((v) => v === undefined ||
        typeof v === "string" && /^[0-9a-f]{64}$/.test(v))) return false;
    }
    return m.schema === "tails.map/1" && typeof m.repository === "string" && typeof m.ref === "string" && objectId(m.head) &&
      Array.isArray(m.commits) && m.commits.length <= 1000 && m.commits[0]?.sha === m.head && m.commits.every(mapCommit) &&
      Array.isArray(m.files) && m.files.every((f) => record(f) && typeof f.path === "string" &&
        (f.status === "present" || f.status === "deleted"));
  } catch { return false; }
}

function ownedOutput(dir: string, name: string, precheck = false): BigIntStats | undefined {
  const path = join(dir, name);
  const old = entry(path);
  if (!old) return undefined;
  const owned = name === "site"
    ? old.isDirectory() && (!readdirSync(path).length || readRegular(join(path, MARKER)) === MARKER_TEXT)
    : ownedMap(path);
  if (!owned) {
    // A competing publisher may have moved this entry during the unlocked pre-check.
    if (precheck && !same(old, entry(path))) return undefined;
    if (name === "site" && old.isDirectory() && !entry(join(path, MARKER))) {
      throw new TailsInputError(`${path} has no .tails-map-site marker. If an earlier tails map wrote it, delete it and run again; otherwise pass --out <another folder>.`);
    }
    throw new TailsInputError(`${path}: refuse to replace unrecognized map output; choose another --out`);
  }
  return old;
}

/** Pin the directory inode. Recovery may find that same inode under a different name. */
function pin(path: string, repo: string, parent: () => string = () => dirname(path)) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | NOFOLLOW);
  const id = fstatSync(fd, { bigint: true });
  const proc = `/proc/self/fd/${fd}`;
  const handle = process.platform === "linux" && existsSync(proc) ? proc : undefined;
  function location(recover = false): string {
    let candidate = path;
    if (recover && !same(entry(candidate), id)) {
      if (handle) candidate = realpathSync.native(handle);
      else {
        const base = parent();
        const name = readdirSync(base).find((n) => same(entry(join(base, n)), id));
        if (name) candidate = join(base, name);
      }
    }
    if (!same(entry(candidate), id)) {
      throw new TailsInputError(`${path}: output directory changed during publication`);
    }
    outside(repo, path, realpathSync.native(candidate));
    return candidate;
  }
  return { path, id, location, access: (recover = false) => { const live = location(recover); return handle ?? live; }, close: () => closeSync(fd) };
}

type Directory = ReturnType<typeof pin>;
type Slot = { dir: Directory; name: string };
type Move = { from: Slot; to: Slot; id: BigIntStats };
type PublishHooks = { beforeRename?: (from: string, to: string) => void };

const ARTIFACTS = ["map.json", "site"] as const;
const LOCK = ".tails-map.lock";
const RECOVERY = ".tails-map.recover-";
const STAGE_NAME = /^\.tails-map-[a-zA-Z0-9]{6}$/;
const OWNER = "owner.json";
const identity = (st: BigIntStats | undefined) => st && `${st.dev}:${st.ino}`;
const errorCode = (e: unknown) => (e as NodeJS.ErrnoException).code;

interface Owner {
  host: string; pid: number; stage: string;
  platform?: string; bootId?: string; pidNamespace?: string; startTime?: string;
}
type Transaction = Owner & { fresh: Record<typeof ARTIFACTS[number], string> };
const inodeId = (v: unknown): v is string => typeof v === "string" && /^\d+:\d+$/.test(v);

// Field 22 follows the command in parentheses, which may contain spaces and closing parentheses.
function startTime(pid: number): string | undefined {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
}

function stageOwner(stage: Directory): Owner {
  const owner: Owner = { host: hostname(), pid: process.pid, platform: process.platform, stage: identity(stage.id)! };
  if (process.platform === "linux") {
    try {
      owner.bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      owner.pidNamespace = readlinkSync("/proc/self/ns/pid");
      owner.startTime = startTime(process.pid);
    } catch { /* Without procfs this run can publish, but its death cannot be verified. */ }
  } else if (process.platform === "darwin") {
    // macOS exposes our own start timestamp, but no start token for an arbitrary PID in Node.
    owner.startTime = String(performance.timeOrigin);
  }
  return owner;
}

function readOwner(path: string): (Owner & { fresh?: Transaction["fresh"] }) | undefined {
  const text = readRegular(path);
  if (!text) return;
  let owner: unknown;
  try { owner = JSON.parse(text); } catch { return; }
  if (!record(owner) || typeof owner.host !== "string" || typeof owner.pid !== "number" || !Number.isSafeInteger(owner.pid) ||
      owner.pid <= 0 || !inodeId(owner.stage)) return;
  const { host, pid, stage } = owner;
  const result: Owner & { fresh?: Transaction["fresh"] } = { host, pid, stage };
  for (const key of ["platform", "bootId", "pidNamespace", "startTime"] as const) {
    if (typeof owner[key] === "string") result[key] = owner[key];
  }
  if (record(owner.fresh) && inodeId(owner.fresh["map.json"]) && inodeId(owner.fresh.site)) {
    result.fresh = { "map.json": owner.fresh["map.json"], site: owner.fresh.site };
  }
  return result;
}

function exitedHere(owner: Owner, self: Owner): boolean {
  if (owner.host !== self.host || owner.platform !== self.platform) return false;
  if (self.platform === "linux" && (!owner.bootId || owner.bootId !== self.bootId ||
      !owner.pidNamespace || owner.pidNamespace !== self.pidNamespace || !owner.startTime || !/^\d+$/.test(owner.startTime))) return false;
  try { process.kill(owner.pid, 0); } catch (e) { return errorCode(e) === "ESRCH"; }
  if (self.platform !== "linux") return false;
  try {
    const now = startTime(owner.pid);
    return !!now && /^\d+$/.test(now) && now !== owner.startTime;
  } catch { return false; }
}

/** A nonempty lock directory cannot be replaced by rename. Only the dead owner's unique
 * entry can be retired, even if two processes observe the same death and one arrives late. */
function takeLock(out: Directory, stage: Directory, self: Owner): () => void {
  const name = basename(stage.path), prepared = join(stage.access(), "lock");
  mkdirSync(prepared, { mode: 0o700 });
  const fresh = Object.fromEntries(ARTIFACTS.map((a) => [a, identity(entry(join(stage.access(), a)))]));
  writeNew(join(prepared, name), JSON.stringify({ ...self, fresh }));
  const lock = join(out.access(), LOCK);
  const lockPath = join(out.path, LOCK);
  const busy = (stageName?: string) => {
    const folders = stageName ? "The lock and staging folders" : "The lock folder";
    const paths = stageName ? [lockPath, join(out.path, stageName)] : [lockPath];
    const quoted = paths.map((path) => `'${path.replaceAll("'", "'\\''")}'`).join(" ");
    return new TailsInputError(`another map publication holds ${lockPath}. ${folders} can be deleted when no other tails map runs. Run rm -r ${quoted}.`);
  };
  for (;;) {
    try { renameSync(prepared, lock); break; } catch (e) {
      if (!["EEXIST", "ENOTEMPTY", "ENOTDIR"].includes(errorCode(e) ?? "")) throw e;
    }
    const existing = entry(lock);
    if (!existing) continue;
    if (!existing.isDirectory()) throw busy();
    try {
      const entries = readdirSync(lock);
      if (!entries.length) continue;
      const old = entries[0]!;
      if (entries.length !== 1 || !STAGE_NAME.test(old)) throw busy();
      const token = join(lock, old), owner = readOwner(token);
      if (!owner?.fresh || !exitedHere(owner, self)) {
        if (!entry(token)) continue;
        throw busy(owner ? old : undefined);
      }
      // Preserve the transaction before vacating the lock. A different contender can
      // now win the lock and still find the same recovery record.
      const journal = join(out.access(), RECOVERY + old);
      try { linkSync(token, journal); } catch (e) {
        if (errorCode(e) !== "EEXIST") throw e;
        const id = entry(token);
        if (!id) continue;
        if (!same(entry(journal), id)) throw busy(old);
      }
      unlinkSync(token);
    } catch (e) {
      if (errorCode(e) !== "ENOENT") throw e;
    }
  }
  return () => {
    const live = join(out.access(true), LOCK);
    unlinkSync(join(live, name));
    try { rmdirSync(live); } catch (e) {
      if (!["ENOENT", "EEXIST", "ENOTEMPTY"].includes(errorCode(e) ?? "")) throw e;
    }
  };
}

/** Once both new artifacts are live, removal of the backups may already have started. */
function recoverInterrupted(out: Directory, repo: string, self: Owner): void {
  for (const journal of readdirSync(out.access())) {
    if (!journal.startsWith(RECOVERY)) continue;
    const name = journal.slice(RECOVERY.length);
    if (!STAGE_NAME.test(name)) continue;
    const receipt = join(out.access(), journal);
    const path = join(out.location(), name);
    try {
      const owner = readOwner(receipt);
      if (!owner?.fresh) throw new Error("unreadable recovery record");
      if (!exitedHere(owner, self)) throw new Error("cannot confirm the recorded owner has exited here");
      const fresh = owner.fresh;
      if (entry(path)) {
        const stage = pin(path, repo);
        try {
          if (owner.stage !== identity(stage.id)) throw new Error("interrupted staging directory changed");
          const installed = ARTIFACTS.every((a) => identity(entry(join(out.access(), a))) === fresh[a]);
          if (!installed) {
            for (const artifact of ARTIFACTS) {
              const saved = join(stage.access(), artifact), live = join(out.access(), artifact);
              const backup = join(stage.access(), "old-" + artifact);
              if (identity(entry(live)) === fresh[artifact]) {
                if (entry(saved)) throw new Error(`interrupted ${artifact} changed`);
                renameSync(live, saved);
              }
              if (entry(backup)) {
                if (entry(live)) throw new Error(`cannot restore interrupted ${artifact}`);
                renameSync(backup, live);
              }
            }
          }
          rmSync(stage.location(), { recursive: true });
        } finally { stage.close(); }
      }
      unlinkSync(receipt);
    } catch (e) {
      throw new TailsInputError(`Recovery record ${join(out.path, journal)} for staging folder ${path}: ${(e as Error).message}. Both can be deleted when no other tails map runs.`);
    }
  }
}

/** Other publishers can still be building. Only retire a marked directory of a proven dead owner. */
function cleanAbandoned(out: Directory, repo: string, self: Owner): void {
  for (const name of readdirSync(out.access())) {
    if (!STAGE_NAME.test(name) || entry(join(out.access(), RECOVERY + name))) continue;
    const path = join(out.location(), name);
    const id = entry(path);
    if (!id?.isDirectory() || identity(id) === self.stage) continue;
    let owner;
    try { owner = readOwner(join(path, OWNER)); } catch { continue; } // Unverified sibling, possibly mid-cleanup.
    if (!owner || owner.stage !== identity(id) || !exitedHere(owner, self)) continue;
    const stage = pin(path, repo);
    try {
      if (same(stage.id, id)) rmSync(stage.location(), { recursive: true });
    } finally { stage.close(); }
  }
}

function* publish(map: HistoryMap, out: Directory, stage: Directory, requested: string, hooks: PublishHooks): Generator<void> {
  const verify = () => {
    if (!same(statSync(requested, { bigint: true, throwIfNoEntry: false }), out.id)) {
      throw new TailsInputError(`${requested}: output directory changed during publication`);
    }
    checkPermissions(requested);
    checkPermissions(out.location());
    stage.location();
  };
  const slot = (dir: Directory, name: string): Slot => ({ dir, name });
  const moved: Move[] = [];
  function move(from: Slot, to: Slot, id: BigIntStats, rollback = false): void {
    if (!rollback) {
      hooks.beforeRename?.(join(from.dir.path, from.name), join(to.dir.path, to.name));
      verify();
    }
    const source = join(from.dir.access(rollback), from.name);
    const target = join(to.dir.access(rollback), to.name);
    if (!same(entry(source), id) || entry(target)) throw new TailsInputError(`${source}: map output changed during publication`);
    renameSync(source, target);
    if (!rollback) moved.push({ from, to, id });
  }

  let keepBackups = false, release: (() => void) | undefined;
  try {
    const staging = stage.access();
    const self = stageOwner(stage);
    writeNew(join(staging, OWNER), JSON.stringify(self));
    verify();
    mkdirSync(join(staging, "site"), { mode: 0o700 });
    writeNew(join(staging, "site", MARKER), MARKER_TEXT);
    for (const [name, content] of mapSiteFiles(map)) {
      const path = join(stage.access(), "site", name);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeNew(path, content);
      yield;
    }
    writeNew(join(stage.access(), "map.json"), toJson(map));
    release = takeLock(out, stage, self);
    recoverInterrupted(out, map.repository, self);
    cleanAbandoned(out, map.repository, self);
    verify();
    const previous = ARTIFACTS.map((name) => ({ name, id: ownedOutput(out.location(), name) }));
    const fresh = ARTIFACTS.map((name) => ({ name, id: entry(join(staging, name))! }));
    for (const { name, id } of previous) if (id) move(slot(out, name), slot(stage, "old-" + name), id);
    for (const { name, id } of fresh) move(slot(stage, name), slot(out, name), id);
    verify();
    for (const { name, id } of fresh) {
      if (!same(entry(join(out.access(), name)), id)) throw new TailsInputError(`${join(requested, name)}: published output changed`);
    }
  } catch (e) {
    try {
      for (const { from, to, id } of moved.reverse()) move(to, from, id, true);
    } catch (rollbackError) {
      keepBackups = true;
      throw new TailsInputError(`${requested}: rollback failed; retained staging at ${stage.path} (${(rollbackError as Error).message})`);
    }
    throw e;
  } finally {
    // lstat identifies the original staging directory; a replacement link or directory is never removed.
    if (!keepBackups) {
      rmSync(stage.location(true), { recursive: true });
      release?.();
    }
  }
}

function* writePair(map: HistoryMap, requested: string, hooks: PublishHooks): Generator<void, void> {
  outside(map.repository, requested, requested);
  const real = physicalPath(requested);
  outside(map.repository, requested, real);
  for (const name of ARTIFACTS) {
    const path = join(real, name);
    outside(map.repository, path, physicalPath(path));
  }
  checkPermissions(requested);
  checkPermissions(real);
  mkdirSync(real, { recursive: true, mode: 0o700 });
  const out = pin(real, map.repository);
  try {
    // Fail before rendering a site. Publication checks both artifacts again under its lock.
    for (const artifact of ARTIFACTS) {
      try { ownedOutput(out.location(), artifact, true); } catch (e) {
        if (errorCode(e) !== "ENOENT") throw e;
      }
    }
    const name = basename(mkdtempSync(join(out.access(), ".tails-map-")));
    const stage = pin(join(real, name), map.repository, () => out.location(true));
    try { yield* publish(map, out, stage, requested, hooks); } finally { stage.close(); }
  } finally { out.close(); }
}

export interface MapOptions {
  readonly ref?: string;
  readonly limit?: string;
  readonly out?: string;
  readonly home: string;
  /** Serve the site after writing it (the default), then open it in a browser unless `open` is false. */
  readonly serve?: boolean;
  readonly open?: boolean;
  readonly port?: number;
}

// Embedded callers own their process's signal handlers and can consume the writer
// synchronously. The executable yields between site files and unwinds the writer before exiting.
const cliEntry = fileURLToPath(new URL("./cli.js", import.meta.url));
const executable = process.argv[1] && existsSync(process.argv[1]) && realpathSync.native(process.argv[1]) === cliEntry;

async function writeInterruptibly(writer: Generator<void, void>): Promise<boolean> {
  let signal: NodeJS.Signals | undefined;
  const interrupt = () => { signal = "SIGINT"; };
  const terminate = () => { signal = "SIGTERM"; };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    for (const _ of writer) {
      await yieldToSignals();
      if (signal) break;
    }
    // A signal can also arrive during the final synchronous renames and staging removal.
    await yieldToSignals();
  } catch (e) {
    // A group signal can stop a synchronous Git read before Node runs our handler.
    await yieldToSignals();
    if (!signal) throw e;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    if (signal) process.kill(process.pid, signal);
  }
  return !signal;
}

/** Writes map.json and site/. With `serve: false` it finishes at once; otherwise it serves the site, like `tails feature`. */
export function mapCommand(root: string, options: MapOptions, hooks: PublishHooks = {}): number | Promise<number> {
  if (process.platform !== "linux" && process.platform !== "darwin") {
    throw new TailsInputError("tails map supports Linux and macOS only.");
  }
  const rawLimit = options.limit ?? "30";
  if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 1000) {
    throw new TailsInputError(`--limit must be an integer from 1 to 1000, got "${rawLimit}"`);
  }
  const map = readHistoryMap(root, { ref: options.ref, limit: Number(rawLimit) });
  const digest = createHash("sha256").update(map.repository).digest("hex").slice(0, 8);
  const out = resolve(options.out ?? join(options.home, "maps", `${basename(map.repository)}-${digest}`));
  const file = join(out, "map.json");
  const site = join(out, "site");
  const failed = (e: unknown): never => {
    if (e instanceof TailsInputError) throw e;
    throw new TailsInputError(`${out}: cannot write map.json there (${(e as Error).message}); choose another --out`);
  };
  const ready = () => {
    console.log(file);
    console.log(join(site, "index.html"));
    if (options.serve === false) return 0;
    return serveAndOpen(site, options.port ?? 4173, options.open ?? true, "tails map").then(() => 0);
  };
  const writer = writePair(map, out, hooks);
  if (executable) return writeInterruptibly(writer).then((written) => written ? ready() : 1, failed);
  try { for (const _ of writer) { /* Synchronous caller. */ } } catch (e) { failed(e); }
  return ready();
}
