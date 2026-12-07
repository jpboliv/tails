// Local, first-parent Git history. No spec documents or working-tree files are read.
import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TailsInputError } from "./model.js";

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "type-changed";
export interface MapChange {
  id: string;
  status: ChangeStatus;
  path: string;
  oldPath?: string;
  binary: boolean;
  added?: number;
  deleted?: number;
}
export interface MapCommit {
  id: string;
  sha: string;
  parents: string[];
  author: string;
  authorDate: string;
  subject: string;
  firstParentMissing: boolean;
  changes: MapChange[];
}
export interface HistoryMap {
  schema: "tails.map/1";
  repository: string;
  ref: string;
  head: string;
  attributes?: { repository?: "unavailable"; infoAttributesSha256?: string; localDiffDriversSha256?: string };
  commits: MapCommit[];
  files: { path: string; status: "present" | "deleted" }[];
}

/**
 * F4: everything that keeps the user's Git configuration out of what Tails parses, in one place.
 * Each value is Git's default; a `-c` value outranks config files and GIT_CONFIG_* variables.
 * Checked and not pinned: diff.noprefix and diff.mnemonicPrefix (diff-tree ignores them, and Tails
 * never reads the a/ and b/ prefixes), color.ui (--no-color) and core.quotePath (-z output is
 * never quoted, and Tails reads no path from a patch).
 */
const PINS = {
  config: [
    "diff.algorithm=myers", // git log line counts follow it
    "core.bigFileThreshold=512m",
    `core.attributesFile=${devNull}`,
    "diff.indentHeuristic=true", // where diff-tree puts a hunk line that could slide
    "diff.renameLimit=1000", // which changes count as renames and copies
    "diff.suppressBlankEmpty=false", // a blank context line keeps its leading space
    "diff.orderFile=/dev/null", // git log lists changes in tree order
    "i18n.logOutputEncoding=UTF-8", // the bytes of author names and subjects
  ].flatMap((setting) => ["-c", setting]),
  /** Every diff: no external diff program, no textconv filter, no color. */
  diff: ["--no-ext-diff", "--no-textconv", "--no-color", "--diff-algorithm=myers", "--submodule=short"],
  /** git log: no signature check text between the records. */
  log: ["--no-show-signature"],
  /** GIT_DIFF_OPTS outranks --unified, so Git does not receive it. */
  env: {
    GIT_DIFF_OPTS: undefined, GIT_ATTR_SOURCE: undefined, GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined,
    GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C",
  },
};
/** Rename and copy detection, the same for the map and its hunks. */
const RENAMES = ["-M", "-C"];
/** The most output Tails reads from one Git process. */
const MAX_OUTPUT = 64 << 20;

class GitBufferError extends TailsInputError {}
/** Only an overflowing diff-tree patch can be displayed as a commit-too-large result. */
export class GitOutputTooLargeError extends GitBufferError {}

interface AttributeSource { tip: string; unavailable?: boolean }

interface PatchBounds { paths: Buffer[]; maxBuffer: number }

/** Node encodes argv as UTF-8. Git's own (non-shell) alias parser can receive other path bytes
 * through a private config file. Both quoting layers preserve literal quotes, backslashes and LF. */
function withPathspec(args: string[], paths: Buffer[], execute: (argv: string[]) => Buffer): Buffer {
  if (paths.every(isUtf8)) return execute([...args, ...paths.map((p) => p.toString())]);
  const quote = (s: string) => '"' + s.replace(/["\\]/g, "\\$&") + '"';
  const words = [...args, ...paths.map((p) => p.toString("latin1"))].map(quote).join(" ");
  const dir = mkdtempSync(join(tmpdir(), "tails-pathspec-"));
  try {
    const config = join(dir, "args");
    writeFileSync(config, '[alias]\n tails-file-patch = ' + quote(words).replaceAll("\n", "\\n") + '\n', "latin1");
    return execute(["-c", `include.path=${config}`, "tails-file-patch"]);
  } finally { rmSync(dir, { recursive: true }); }
}

/** Run Git with the pins. Output stays bytes, because paths need not be UTF-8 (F6). */
function run(root: string, args: string[], options: string[] = [], env: NodeJS.ProcessEnv = {}, bounds?: PatchBounds): Buffer {
  const maxBuffer = bounds?.maxBuffer ?? MAX_OUTPUT;
  try {
    const pathMode = bounds ? "--no-literal-pathspecs" : "--literal-pathspecs";
    const execute = (argv: string[]) => execFileSync("git", [...PINS.config, pathMode, "-C", root, ...options, ...argv], {
      stdio: ["ignore", "pipe", "pipe"], maxBuffer,
      env: { ...process.env, ...PINS.env, ...env,
        ...(bounds && { GIT_GLOB_PATHSPECS: undefined, GIT_NOGLOB_PATHSPECS: undefined, GIT_ICASE_PATHSPECS: undefined }) },
    });
    return bounds ? withPathspec(args, bounds.paths, execute) : execute(args);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOBUFS") throw e;
    const ErrorType = args[0] === "diff-tree" && args.includes("-p") ? GitOutputTooLargeError : GitBufferError;
    throw new ErrorType(`${root}: git ${args[0]} printed more than ${bounds ? maxBuffer + " bytes" : "64 MiB"}, the most tails map reads at once`);
  }
}

/** Older Git reads attributes from the worktree and then the index. Give it empty versions of both. */
function runDiff(root: string, args: string[], source: AttributeSource, bounds?: PatchBounds): Buffer {
  if (!source.unavailable) {
    try {
      return run(root, args, [`--attr-source=${source.tip}`], {}, bounds);
    } catch (e) {
      if (!/unknown (?:option|switch).*attr-source/i.test((e as { stderr?: Buffer }).stderr?.toString() ?? "")) throw e;
      source.unavailable = true;
    }
  }
  // Git accepts a worktree's .git file here as well as an ordinary or bare Git directory.
  const dotGit = resolve(root, process.env.GIT_DIR ?? ".git");
  const gitDir = existsSync(dotGit) ? dotGit : root;
  const empty = mkdtempSync(join(tmpdir(), "tails-attributes-"));
  try {
    return run(root, args, [`--git-dir=${gitDir}`, `--work-tree=${empty}`, "-C", empty], { GIT_INDEX_FILE: join(empty, "index") }, bounds);
  } finally {
    rmdirSync(empty);
  }
}

function git(root: string, args: string[], source?: AttributeSource, bounds?: PatchBounds): Buffer {
  try {
    return source ? runDiff(root, args, source, bounds) : run(root, args);
  } catch (e) {
    if (e instanceof TailsInputError) throw e;
    const stderr = (e as { stderr?: Buffer }).stderr?.toString("utf8").trim() || String(e);
    throw new TailsInputError(`${root}: ${missingObjects(root, stderr) ?? `git ${args[0]} failed: ${stderr}`}`);
  }
}

const text = (root: string, args: string[]): string => git(root, args).toString("utf8");

/** F7: in a partial clone, name the clone and the objects that are not local, not Git's raw error. */
function missingObjects(root: string, stderr: string): string | undefined {
  const objects = [...new Set(stderr.match(/\b(?:[0-9a-f]{64}|[0-9a-f]{40})\b/g) ?? [])];
  const remote = objects.length ? promisorRemote(root) : undefined;
  if (remote === undefined) return undefined;
  return `this is a partial clone of promisor remote "${remote}", and ${objects.length === 1 ? `object ${objects[0]} is` : `objects ${objects.join(", ")} are`} ` +
    "not local. tails map never fetches objects: fetch them first, or map a full clone.";
}

/** The remote a partial clone promises objects from: `remote.<name>.promisor`, or the older `extensions.partialClone`. */
function promisorRemote(root: string): string | undefined {
  let config: string;
  try {
    config = run(root, ["config", "--get-regexp", "^(remote\\..*\\.promisor|extensions\\.partialclone)$"]).toString("utf8");
  } catch (e) {
    if (e instanceof GitBufferError) throw e;
    return undefined;
  }
  for (const line of config.split("\n")) {
    const space = line.indexOf(" ");
    const key = line.slice(0, space), value = line.slice(space + 1);
    if (key === "extensions.partialclone") return value;
    if (space > 0 && /^(true|yes|on|1)$/i.test(value)) return key.slice("remote.".length, -".promisor".length);
  }
  return undefined;
}

function repositoryPath(input: string): string {
  try {
    const root = resolve(input);
    const bare = text(root, ["rev-parse", "--is-bare-repository"]).trim() === "true";
    return realpathSync(text(root, ["rev-parse", bare ? "--absolute-git-dir" : "--show-toplevel"]).trim());
  } catch (e) {
    if (e instanceof GitBufferError) throw e;
    throw new TailsInputError(`${input}: not a Git repository`);
  }
}

function resolveCommit(root: string, ref: string): string {
  try {
    return text(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
  } catch (e) {
    if (e instanceof GitBufferError) throw e;
    // F9: in a new repository, or on an orphan branch, HEAD names a branch that has no commits yet.
    const branch = ref === "HEAD" ? unbornBranch(root) : undefined;
    throw new TailsInputError(branch ? `${root}: no commits yet on branch "${branch}"; there is no history to map` : `${root}: unknown ref "${ref}"`);
  }
}

function unbornBranch(root: string): string | undefined {
  try {
    return run(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).toString("utf8").trim() || undefined;
  } catch (e) {
    if (e instanceof GitBufferError) throw e;
    return undefined;
  }
}

/** The parents a commit object names. Git hides a shallow boundary's parents from rev-parse and log. */
function storedParents(root: string, sha: string): string[] {
  const headers = text(root, ["cat-file", "commit", sha]).split("\n\n", 1)[0]!;
  return [...headers.matchAll(/^parent ([0-9a-f]+)$/gm)].map((m) => m[1]!);
}

function hasCommit(root: string, sha: string): boolean {
  try {
    run(root, ["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch (e) {
    if (e instanceof GitBufferError) throw e;
    return false;
  }
}

const NUL = 0x00, TAB = 0x09, NEWLINE = 0x0a, QUOTE = 0x22, COLON = 0x3a;
const COMMIT = Buffer.from("COMMIT");
const C_ESCAPES: Record<number, string> = { 0x07: "a", 0x08: "b", 0x09: "t", 0x0a: "n", 0x0b: "v", 0x0c: "f", 0x0d: "r", 0x22: '"', 0x5c: "\\" };

/**
 * F6: a Git path as text. A UTF-8 path stays as it is. A path that is not UTF-8, or that starts with a
 * double quote, is written in Git's C-style quoting (as with core.quotePath=true), quotes included,
 * so that every path keeps a distinct name that maps back to its bytes.
 */
export function pathText(bytes: Buffer): string {
  if (bytes[0] !== QUOTE && isUtf8(bytes)) return bytes.toString("utf8");
  let quoted = '"';
  for (const byte of bytes) {
    const escape = C_ESCAPES[byte];
    quoted += escape ? `\\${escape}` : byte < 0x20 || byte >= 0x7f ? `\\${byte.toString(8).padStart(3, "0")}` : String.fromCharCode(byte);
  }
  return `${quoted}"`;
}

const UNESCAPE: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 0x22, "\\": 0x5c };

/** The bytes of a path as map.json writes it: the inverse of pathText. */
export function pathBytes(text: string): Buffer {
  if (text.length < 2 || text[0] !== '"' || !text.endsWith('"')) return Buffer.from(text, "utf8");
  const bytes: number[] = [];
  for (let i = 1; i < text.length - 1; i++) {
    const ch = text[i]!;
    if (ch !== "\\") { bytes.push(ch.charCodeAt(0)); continue; }
    const next = text[++i]!;
    if (next >= "0" && next <= "7") { bytes.push(parseInt(text.slice(i, i + 3), 8)); i += 2; }
    else bytes.push(UNESCAPE[next] ?? next.charCodeAt(0));
  }
  return Buffer.from(bytes);
}

/** Split -z output into its byte fields. */
function fields(output: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let start = 0;
  for (let end = output.indexOf(NUL); end !== -1; end = output.indexOf(NUL, start)) {
    out.push(output.subarray(start, end));
    start = end + 1;
  }
  out.push(output.subarray(start));
  return out;
}

const STATUSES: Record<string, ChangeStatus> = { A: "added", M: "modified", D: "deleted", R: "renamed", C: "copied", T: "type-changed" };

/** Consume NUL-delimited raw records and numstats, never splitting or trimming a path. */
function parseLog(output: Buffer): MapCommit[] {
  const tokens = fields(output);
  const commits: MapCommit[] = [];
  let commit: MapCommit | undefined;
  let statIndex = 0;
  const complete = () => {
    if (commit && statIndex !== commit.changes.length) throw new TailsInputError("git log: incomplete change statistics");
  };
  for (let i = 0; i < tokens.length;) {
    let token = tokens[i++]!;
    let skip = 0;
    while (token[skip] === NEWLINE) skip++;
    token = token.subarray(skip);
    if (!token.length) continue;
    if (token.equals(COMMIT)) {
      complete();
      const sha = tokens[i++]!.toString();
      const parents = tokens[i++]!.toString();
      commit = {
        id: sha, sha, parents: parents ? parents.split(" ") : [], author: tokens[i++]!.toString(),
        authorDate: tokens[i++]!.toString(), subject: tokens[i++]!.toString(), firstParentMissing: false, changes: [],
      };
      commits.push(commit);
      statIndex = 0;
      continue;
    }
    if (!commit) throw new TailsInputError("git log: missing commit header");
    if (token[0] === COLON) {
      const code = token.toString().split(" ").at(-1)![0]!;
      const status = STATUSES[code];
      if (!status) throw new TailsInputError(`git log: unsupported change status ${code}`);
      const firstPath = pathText(tokens[i++]!);
      const oldPath = code === "R" || code === "C" ? firstPath : undefined;
      const path = oldPath === undefined ? firstPath : pathText(tokens[i++]!);
      commit.changes.push({ id: `${commit.sha}:${path}`, status, path, ...(oldPath === undefined ? {} : { oldPath }), binary: false });
      continue;
    }
    // "<added>\t<deleted>\t<path>", or an empty path and then both paths of a rename or copy.
    const tab = token.indexOf(TAB);
    const tab2 = tab < 0 ? -1 : token.indexOf(TAB, tab + 1);
    const added = token.subarray(0, Math.max(tab, 0)).toString();
    const deleted = token.subarray(tab + 1, Math.max(tab2, 0)).toString();
    if (tab2 < 0 || !/^(\d+|-)$/.test(added) || !/^(\d+|-)$/.test(deleted)) throw new TailsInputError("git log: invalid change statistics");
    let path = pathText(token.subarray(tab2 + 1));
    let oldPath: string | undefined;
    if (!path) { oldPath = pathText(tokens[i++]!); path = pathText(tokens[i++]!); }
    const change = commit.changes[statIndex++];
    if (!change || change.path !== path || change.oldPath !== oldPath) throw new TailsInputError("git log: change statistics do not match paths");
    change.binary = added === "-" || deleted === "-";
    if (!change.binary) { change.added = Number(added); change.deleted = Number(deleted); }
  }
  complete();
  return commits;
}

export function readHistoryMap(input: string, options: { ref?: string; limit?: number } = {}): HistoryMap {
  const limit = options.limit ?? 30;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new TailsInputError(`--limit must be an integer from 1 to 1000, got "${limit}"`);
  const repository = repositoryPath(input);
  const ref = options.ref ?? "HEAD";
  const head = resolveCommit(repository, ref);
  const source: AttributeSource = { tip: head };
  const commits = parseLog(git(repository, [
    "log", "--first-parent", "--diff-merges=first-parent", "--root", "--raw", "--numstat", "-z", "--no-abbrev",
    ...PINS.log, ...PINS.diff, ...RENAMES, `--max-count=${limit}`, "--format=%x00COMMIT%x00%H%x00%P%x00%an%x00%aI%x00%s%x00", head, "--",
  ], source));

  // Git treats shallow boundaries as roots, even when the stored commit names parents.
  const commonDir = resolve(repository, text(repository, ["rev-parse", "--git-common-dir"]).trimEnd());
  const shallowPath = join(commonDir, "shallow");
  const shallow = new Set(existsSync(shallowPath) ? readFileSync(shallowPath, "utf8").trim().split("\n") : []);
  for (const commit of commits) {
    if (!shallow.has(commit.sha)) continue;
    commit.parents = storedParents(repository, commit.sha);
    if (!commit.parents.length) continue;
    if (!hasCommit(repository, commit.parents[0]!)) {
      commit.firstParentMissing = true;
      commit.changes = [];
      continue;
    }
    // A shallow boundary can still have its parent object locally (e.g. another branch).
    const diff = git(repository, ["diff-tree", "-r", "--raw", "--numstat", "-z", "--no-abbrev", ...PINS.diff, ...RENAMES, commit.parents[0]!, commit.sha, "--"], source);
    commit.changes = parseLog(Buffer.concat([Buffer.from(`\0COMMIT\0${commit.sha}\0\0\0\0\0`), diff]))[0]!.changes;
  }

  const present = new Set(fields(git(repository, ["ls-tree", "-r", "--name-only", "-z", head])).filter((f) => f.length).map(pathText));
  const paths = new Set(present);
  for (const commit of commits) for (const change of commit.changes) {
    if (change.status === "deleted") paths.add(change.path);
    if (change.status === "renamed") paths.add(change.oldPath!);
  }
  // Git has no switch for info/attributes. Identify the exact override file when Git consults it.
  const infoPath = join(commonDir, "info", "attributes");
  const attributes: NonNullable<HistoryMap["attributes"]> = {};
  if (source.unavailable) attributes.repository = "unavailable";
  if (existsSync(infoPath)) attributes.infoAttributesSha256 = createHash("sha256").update(readFileSync(infoPath)).digest("hex");
  // Git has no switch for suppressing just the repository's driver definitions. Personal and
  // system config are already disabled. These local keys can still affect binary detection or headers.
  try {
    const drivers = run(repository, ["config", "--includes", "-z", "--get-regexp", "^diff\\..+\\.(binary|funcname|xfuncname)$"]);
    attributes.localDiffDriversSha256 = createHash("sha256").update(drivers).digest("hex");
  } catch (e) {
    if (e instanceof TailsInputError) throw e;
    if ((e as { status?: number }).status !== 1) throw new TailsInputError(`${repository}: git config failed to read local diff drivers (${(e as Error).message})`);
  }
  return {
    schema: "tails.map/1", repository, ref, head, commits,
    ...(Object.keys(attributes).length ? { attributes } : {}),
    files: [...paths].sort().map((path) => ({ path, status: present.has(path) ? "present" : "deleted" })),
  };
}

export interface HunkLine {
  kind: "context" | "added" | "deleted";
  text: string;
  oldLine: number | null;
  newLine: number | null;
  noNewline?: boolean;
}
export interface FileHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: HunkLine[];
}

/** One `diff --git` section: the file versions its `index` line names, and its hunks. */
interface PatchSection {
  index?: string;
  bytes: number;
  binary: boolean;
  hunks: FileHunk[];
}

function parseSections(patch: Buffer): PatchSection[] {
  const sections: PatchSection[] = [];
  let section: PatchSection | undefined;
  let hunk: FileHunk | undefined;
  let oldLine = 0, newLine = 0, oldLeft = 0, newLeft = 0;
  let sectionStart = 0;
  for (let start = 0, end: number; start < patch.length; start = end + 1) {
    end = patch.indexOf(NEWLINE, start);
    if (end < 0) end = patch.length;
    const line = patch.toString("utf8", start, end);
    if (oldLeft > 0 || newLeft > 0) {
      // A hunk's counts say how many lines it holds. An empty line can only be a blank context line.
      const kind = line[0] === "+" ? "added" : line[0] === "-" ? "deleted" : line[0] === " " || line === "" ? "context" : undefined;
      if (kind && hunk) {
        if (kind !== "added") oldLeft--;
        if (kind !== "deleted") newLeft--;
        hunk.lines.push({ kind, text: line.slice(1), oldLine: kind === "added" ? null : oldLine++, newLine: kind === "deleted" ? null : newLine++ });
        continue;
      }
    }
    if (line.startsWith("\\")) {
      const last = hunk?.lines.at(-1);
      if (last) last.noNewline = true;
      continue;
    }
    if (oldLeft > 0 || newLeft > 0) throw new TailsInputError("git diff-tree: incomplete hunk");
    if (line.startsWith("diff --git ")) {
      if (section) section.bytes = start - sectionStart;
      sectionStart = start;
      section = { hunks: [], bytes: 0, binary: false };
      sections.push(section);
      hunk = undefined;
      continue;
    }
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (section && header) {
      hunk = { oldStart: Number(header[1]), oldCount: Number(header[2] ?? 1), newStart: Number(header[3]), newCount: Number(header[4] ?? 1), lines: [] };
      oldLine = hunk.oldStart; newLine = hunk.newStart; oldLeft = hunk.oldCount; newLeft = hunk.newCount;
      section.hunks.push(hunk);
      continue;
    }
    const index = section && !section.hunks.length ? /^index ([0-9a-f]+\.\.[0-9a-f]+)/.exec(line) : null;
    if (index) section!.index = index[1];
    if (section && line.startsWith("Binary files ")) section.binary = true;
  }
  if (section) section.bytes = patch.length - sectionStart;
  return sections;
}

export interface FilePatch {
  oldMode: string;
  oldBlob: string;
  bytes: number;
  /** Absent when the commit's patch exceeded the buffer and only raw records were read. */
  hunks?: FileHunk[];
}

interface PatchRecord extends FilePatch {
  newBlob: string;
  code: string;
  oldPath?: string;
  rawBytes: number;
}

/**
 * Raw records come first, then a NUL, then the patch. Each record has one patch section, and a type
 * change has two (the old file removed, the new one added), in the same order. A section's `index`
 * line names its file versions, which proves that sections and records line up.
 */
function parsePatch(output: Buffer, rawOnly = false): Map<string, PatchRecord> {
  const patches = new Map<string, PatchRecord>();
  let pos = 0;
  const field = (): Buffer => {
    const end = output.indexOf(NUL, pos);
    if (end < 0) throw new TailsInputError("git diff-tree: incomplete change record");
    const value = output.subarray(pos, end);
    pos = end + 1;
    return value;
  };
  while (output[pos] === COLON) {
    const start = pos;
    const [mode = "", , oldBlob = "", newBlob = "", code = ""] = field().toString().split(" ");
    const first = pathText(field());
    const moved = code[0] === "R" || code[0] === "C";
    const path = moved ? pathText(field()) : first;
    patches.set(path, { code: code[0]!, oldPath: moved ? first : undefined, oldMode: mode.slice(1),
      oldBlob, newBlob, rawBytes: pos - start, bytes: 0 });
  }
  if (pos < output.length && output[pos++] !== NUL) throw new TailsInputError("git diff-tree: unexpected output after the change records");
  if (rawOnly) return patches;
  const sections = parseSections(output.subarray(pos));
  let next = 0;
  for (const file of patches.values()) {
    const none = "0".repeat(file.oldBlob.length);
    const pairs = file.code === "T" ? [[file.oldBlob, none], [none, file.newBlob]] : [[file.oldBlob, file.newBlob]];
    const list: FileHunk[] = [];
    let binary = false;
    for (const [from, to] of pairs) {
      const section = sections[next++];
      if (!section || section.index !== (from === to ? undefined : `${from}..${to}`)) throw new TailsInputError("git diff-tree: patch sections do not match the changes");
      list.push(...section.hunks);
      file.bytes += section.bytes;
      binary ||= section.binary;
    }
    file.hunks = binary ? [] : list;
  }
  if (next !== sections.length) throw new TailsInputError("git diff-tree: patch sections do not match the changes");
  return patches;
}

type ResolvedCommit = Pick<MapCommit, "sha" | "parents">;
const RAW = ["diff-tree", "-r", "--root", "--no-commit-id", "--raw", "-z", "--no-abbrev"];
const PATCH = ["-p", "--full-index", "--unified=3"];

function resolveComparison(input: string, ref: string): { repository: string; commit: ResolvedCommit } {
  const repository = repositoryPath(input);
  const sha = resolveCommit(repository, ref);
  return { repository, commit: { sha, parents: storedParents(repository, sha) } };
}

function comparison(repository: string, commit: ResolvedCommit, source: AttributeSource, flags: string[], bounds?: PatchBounds): Buffer {
  const parent = commit.parents[0];
  const revisions = parent ? [parent, commit.sha] : [commit.sha];
  try {
    return git(repository, [...RAW, ...flags, ...PINS.diff, ...RENAMES, ...revisions, "--"], source, bounds);
  } catch (e) {
    if (!(e instanceof GitBufferError) && parent && !hasCommit(repository, parent)) {
      throw new TailsInputError(`${commit.sha}: first parent ${parent} is missing; hunks are unavailable`);
    }
    throw e;
  }
}

/** With a mapped commit, input is its canonical repository and only diff-tree runs.
 * A caller with a ref can still start from any directory in the checkout. */
export function readCommitPatch(input: string, ref: string | ResolvedCommit, attributes?: AttributeSource,
  recoverOverflow: boolean | { changes: MapChange[]; fileLimit: number } = false): Map<string, FilePatch> {
  const { repository, commit } = typeof ref === "string" ? resolveComparison(input, ref) : { repository: input, commit: ref };
  const source = attributes ?? { tip: commit.sha };
  try {
    return parsePatch(comparison(repository, commit, source, PATCH));
  } catch (e) {
    if (!recoverOverflow || !(e instanceof GitOutputTooLargeError)) throw e;
    const records = parsePatch(comparison(repository, commit, source, []), true);
    if (recoverOverflow === true) return records;
    for (const change of recoverOverflow.changes) {
      const record = records.get(change.path);
      if (!record || change.binary) continue;
      try {
        records.set(change.path, readFilePatch(repository, commit, source, change.path, record, recoverOverflow.fileLimit));
      } catch (fileError) {
        if (!(fileError instanceof GitOutputTooLargeError)) throw fileError;
      }
    }
    return records;
  }
}

/** A literal directory path also selects its descendants. Escape the first byte of the leaf to
 * force an exact glob match even when a file became a directory at the other revision. */
function exactPathspec(path: string): Buffer {
  const name = pathBytes(path).toString("latin1");
  const leaf = name.lastIndexOf("/") + 1;
  let pattern = ":(top,glob)";
  for (let i = 0; i < name.length; i++) {
    const byte = name[i]!;
    if (i === leaf || "\\*?[".includes(byte)) pattern += "\\";
    pattern += byte;
  }
  return Buffer.from(pattern, "latin1");
}

/** A pathspec containing both sides preserves rename/copy detection. Filtering for moved pairs
 * excludes a copy source's own (possibly enormous) edit. Check the original object IDs as well. */
function readFilePatch(repository: string, commit: ResolvedCommit, source: AttributeSource,
  path: string, record: PatchRecord, limit: number): PatchRecord {
  const paths = (record.oldPath === undefined ? [path] : [record.oldPath, path]).map(exactPathspec);
  const filter = record.oldPath === undefined ? record.code : "RC";
  const bounds = { paths, maxBuffer: limit + record.rawBytes + 1 + (record.code === "C" ? 4 : 0) };
  const output = comparison(repository, commit, source, [...PATCH, "--diff-filter=" + filter], bounds);
  const patch = parsePatch(output).get(path);
  if (!patch || patch.oldPath !== record.oldPath || patch.oldBlob !== record.oldBlob || patch.newBlob !== record.newBlob) {
    throw new TailsInputError(`${commit.sha}: file patch does not match the recorded change for ${path}`);
  }
  // With only one destination Git may call a copy a rename. Account for the two header labels.
  if (record.code === "C" && patch.code === "R") patch.bytes -= 4;
  return patch;
}

/** File hunks keyed by map path. A patch above 64 MiB throws GitOutputTooLargeError. */
export function readCommitHunks(input: string, ref: string | ResolvedCommit, attrTip?: string): Map<string, FileHunk[]> {
  const source = attrTip === undefined ? undefined : { tip: attrTip };
  return new Map([...readCommitPatch(input, ref, source)].map(([path, patch]) => [path, patch.hunks!]));
}

/** A standalone lookup first reads raw identities, then only the selected file's patch. */
export function readFileHunks(input: string, ref: string, path: string, attrTip?: string): FileHunk[] {
  const { repository, commit } = resolveComparison(input, ref);
  const source = { tip: attrTip ?? commit.sha };
  const record = parsePatch(comparison(repository, commit, source, []), true).get(path);
  return record ? readFilePatch(repository, commit, source, path, record, MAX_OUTPUT).hunks! : [];
}
