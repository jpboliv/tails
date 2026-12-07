import { createHash } from "node:crypto";
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, type BigIntStats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readHistoryMap, type HistoryMap } from "./history-map.js";
import { writeMapSite } from "./map-site.js";
import { TailsInputError } from "./model.js";
import { serveAndOpen } from "./serve-open.js";
import { toJson } from "./util.js";

/** Resolve existing ancestors too: an output symlink must not lead back into the repo. */
function physicalPath(path: string): string {
  if (existsSync(path)) return realpathSync(path);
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
const same = (a: BigIntStats | undefined, b: BigIntStats) => a?.dev === b.dev && a.ino === b.ino;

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
        throw new TailsInputError(`${path}: another user can modify this output location; choose a private --out`);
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
const record = (v: unknown, keys: readonly string[]): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) && Object.keys(v).every((key) => keys.includes(key));

function mapChange(v: unknown, sha: string): boolean {
  if (!record(v, ["id", "status", "path", "oldPath", "binary", "added", "deleted"]) || typeof v.path !== "string" ||
      v.id !== `${sha}:${v.path}` || typeof v.status !== "string" || typeof v.binary !== "boolean") return false;
  if (!["added", "modified", "deleted", "renamed", "copied", "type-changed"].includes(v.status)) return false;
  const moved = v.status === "renamed" || v.status === "copied";
  if (moved ? typeof v.oldPath !== "string" : Object.hasOwn(v, "oldPath")) return false;
  return v.binary ? !Object.hasOwn(v, "added") && !Object.hasOwn(v, "deleted") : count(v.added) && count(v.deleted);
}

function mapCommit(v: unknown): boolean {
  if (!record(v, ["id", "sha", "parents", "author", "authorDate", "subject", "firstParentMissing", "changes"])) return false;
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
    if (!record(m, ["schema", "repository", "ref", "head", "commits", "files", "attributes"])) return false;
    if (m.attributes !== undefined) {
      if (!record(m.attributes, ["repository", "infoAttributesSha256", "localDiffDriversSha256"])) return false;
      if (!Object.entries(m.attributes).every(([key, v]) => key === "repository" ? v === "unavailable" :
        typeof v === "string" && /^[0-9a-f]{64}$/.test(v))) return false;
    }
    return m.schema === "tails.map/1" && typeof m.repository === "string" && typeof m.ref === "string" && objectId(m.head) &&
      Array.isArray(m.commits) && m.commits.length <= 1000 && m.commits[0]?.sha === m.head && m.commits.every(mapCommit) &&
      Array.isArray(m.files) && m.files.every((f) => record(f, ["path", "status"]) && typeof f.path === "string" &&
        (f.status === "present" || f.status === "deleted"));
  } catch { return false; }
}

function ownedOutput(dir: string, name: string): BigIntStats | undefined {
  const path = join(dir, name);
  const old = entry(path);
  if (!old) return undefined;
  const owned = name === "site"
    ? old.isDirectory() && (!readdirSync(path).length || readRegular(join(path, MARKER)) === MARKER_TEXT)
    : ownedMap(path);
  if (!owned) throw new TailsInputError(`${path}: refuse to replace unrecognized map output; choose another --out`);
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
    if (!same(entry(candidate), id) || realpathSync.native(candidate) !== candidate) {
      throw new TailsInputError(`${path}: output directory changed during publication`);
    }
    outside(repo, path, candidate);
    return candidate;
  }
  return { path, location, access: (recover = false) => { const live = location(recover); return handle ?? live; }, close: () => closeSync(fd) };
}

type Directory = ReturnType<typeof pin>;
type Slot = { dir: Directory; name: string };
type Move = { from: Slot; to: Slot; id: BigIntStats };
type PublishHooks = { beforeRename?: (from: string, to: string) => void };

function publish(map: HistoryMap, out: Directory, stage: Directory, requested: string, hooks: PublishHooks): void {
  const verify = () => {
    if (physicalPath(requested) !== out.path) throw new TailsInputError(`${requested}: output directory changed during publication`);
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

  let keepBackups = false;
  try {
    verify();
    const previous = ["map.json", "site"].map((name) => ({ name, id: ownedOutput(out.location(), name) }));
    const staging = stage.access();
    mkdirSync(join(staging, "site"), { mode: 0o700 });
    writeNew(join(staging, "site", MARKER), MARKER_TEXT);
    writeMapSite(map, (name, content) => {
      const path = join(stage.access(), "site", name);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeNew(path, content);
    });
    writeNew(join(stage.access(), "map.json"), toJson(map));
    const fresh = previous.map(({ name }) => ({ name, id: entry(join(staging, name))! }));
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
    if (!keepBackups) rmSync(stage.location(true), { recursive: true });
  }
}

function writePair(map: HistoryMap, requested: string, hooks: PublishHooks): void {
  outside(map.repository, requested, requested);
  for (const path of [requested, join(requested, "map.json"), join(requested, "site")]) outside(map.repository, path, physicalPath(path));
  const real = physicalPath(requested);
  checkPermissions(requested);
  checkPermissions(real);
  mkdirSync(real, { recursive: true, mode: 0o700 });
  const out = pin(real, map.repository);
  const lockName = ".tails-map.lock";
  try {
    let lock: number;
    try {
      lock = openSync(join(out.access(), lockName), CREATE, 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new TailsInputError(`${requested}: another map publication holds ${lockName}`);
      throw e;
    }
    const lockId = fstatSync(lock, { bigint: true });
    try {
      const name = basename(mkdtempSync(join(out.access(), ".tails-map-")));
      const stage = pin(join(real, name), map.repository, () => out.location(true));
      try { publish(map, out, stage, requested, hooks); } finally { stage.close(); }
    } finally {
      try {
        const lockPath = join(out.access(true), lockName);
        if (same(entry(lockPath), lockId)) unlinkSync(lockPath);
      } finally { closeSync(lock); }
    }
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

/** Writes map.json and site/. With `serve: false` it finishes at once; otherwise it serves the site, like `tails feature`. */
export function mapCommand(root: string, options: MapOptions, hooks: PublishHooks = {}): number | Promise<number> {
  const rawLimit = options.limit ?? "30";
  if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 1000) {
    throw new TailsInputError(`--limit must be an integer from 1 to 1000, got "${rawLimit}"`);
  }
  const map = readHistoryMap(root, { ref: options.ref, limit: Number(rawLimit) });
  const digest = createHash("sha256").update(map.repository).digest("hex").slice(0, 8);
  const out = resolve(options.out ?? join(options.home, "maps", `${basename(map.repository)}-${digest}`));
  const file = join(out, "map.json");
  const site = join(out, "site");
  try {
    writePair(map, out, hooks);
  } catch (e) {
    if (e instanceof TailsInputError) throw e;
    throw new TailsInputError(`${out}: cannot write map.json there (${(e as Error).message}); choose another --out`);
  }
  console.log(file);
  console.log(join(site, "index.html"));
  if (options.serve === false) return 0;
  return serveAndOpen(site, options.port ?? 4173, options.open ?? true, "tails map").then(() => 0);
}
