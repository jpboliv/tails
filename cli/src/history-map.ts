// Local, first-parent Git history. No spec documents or working-tree files are read.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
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
  commits: MapCommit[];
  files: { path: string; status: "present" | "deleted" }[];
}

function git(root: string, args: string[]): string {
  try {
    return execFileSync("git", ["--literal-pathspecs", "-C", root, ...args], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20,
      // Partial clones must not fetch objects as a side effect of reading a map.
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    });
  } catch (e) {
    const error = e as { stderr?: string };
    throw new TailsInputError(`${root}: git ${args[0]} failed: ${error.stderr?.trim() || String(e)}`);
  }
}

function repositoryPath(input: string): string {
  try {
    const root = resolve(input);
    const bare = git(root, ["rev-parse", "--is-bare-repository"]).trim() === "true";
    return realpathSync(git(root, ["rev-parse", bare ? "--absolute-git-dir" : "--show-toplevel"]).trim());
  } catch {
    throw new TailsInputError(`${input}: not a Git repository`);
  }
}

function resolveCommit(root: string, ref: string): string {
  try {
    return git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
  } catch {
    throw new TailsInputError(`${root}: unknown ref "${ref}"`);
  }
}

const STATUSES: Record<string, ChangeStatus> = { A: "added", M: "modified", D: "deleted", R: "renamed", C: "copied", T: "type-changed" };
const DIFF_OPTIONS = ["--no-ext-diff", "--no-textconv", "--no-color", "-M", "-C"];

/** Consume NUL-delimited raw records and numstats, never splitting or trimming a path. */
function parseLog(output: string): MapCommit[] {
  const tokens = output.split("\0");
  const commits: MapCommit[] = [];
  let commit: MapCommit | undefined;
  let statIndex = 0;
  const complete = () => {
    if (commit && statIndex !== commit.changes.length) throw new TailsInputError("git log: incomplete change statistics");
  };
  for (let i = 0; i < tokens.length;) {
    const token = tokens[i++]!.replace(/^\n+/, "");
    if (!token) continue;
    if (token === "COMMIT") {
      complete();
      const sha = tokens[i++]!;
      const parents = tokens[i++]!;
      commit = {
        id: sha, sha, parents: parents ? parents.split(" ") : [], author: tokens[i++]!,
        authorDate: tokens[i++]!, subject: tokens[i++]!, firstParentMissing: false, changes: [],
      };
      commits.push(commit);
      statIndex = 0;
      continue;
    }
    if (!commit) throw new TailsInputError("git log: missing commit header");
    if (token.startsWith(":")) {
      const code = token.split(" ").at(-1)![0]!;
      const status = STATUSES[code];
      if (!status) throw new TailsInputError(`git log: unsupported change status ${code}`);
      const firstPath = tokens[i++]!;
      const oldPath = code === "R" || code === "C" ? firstPath : undefined;
      const path = oldPath === undefined ? firstPath : tokens[i++]!;
      commit.changes.push({ id: `${commit.sha}:${path}`, status, path, ...(oldPath === undefined ? {} : { oldPath }), binary: false });
      continue;
    }
    const stat = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(token);
    if (!stat) throw new TailsInputError("git log: invalid change statistics");
    let path = stat[3]!;
    let oldPath: string | undefined;
    if (!path) { oldPath = tokens[i++]!; path = tokens[i++]!; }
    const change = commit.changes[statIndex++];
    if (!change || change.path !== path || change.oldPath !== oldPath) throw new TailsInputError("git log: change statistics do not match paths");
    change.binary = stat[1] === "-" || stat[2] === "-";
    if (!change.binary) { change.added = Number(stat[1]); change.deleted = Number(stat[2]); }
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
  const commits = parseLog(git(repository, [
    "log", "--first-parent", "--diff-merges=first-parent", "--root", "--raw", "--numstat", "-z", "--no-abbrev",
    ...DIFF_OPTIONS, `--max-count=${limit}`, "--format=%x00COMMIT%x00%H%x00%P%x00%an%x00%aI%x00%s%x00", head, "--",
  ]));

  // Git treats shallow boundaries as roots, even when the stored commit names parents.
  const shallowFile = git(repository, ["rev-parse", "--git-path", "shallow"]).trim();
  const shallowPath = resolve(repository, shallowFile);
  const shallow = new Set(existsSync(shallowPath) ? readFileSync(shallowPath, "utf8").trim().split("\n") : []);
  for (const commit of commits) {
    if (!shallow.has(commit.sha)) continue;
    const headers = git(repository, ["cat-file", "-p", commit.sha]).split("\n\n", 1)[0]!;
    commit.parents = [...headers.matchAll(/^parent ([0-9a-f]+)$/gm)].map((m) => m[1]!);
    if (!commit.parents.length) continue;
    try {
      git(repository, ["cat-file", "-e", `${commit.parents[0]}^{commit}`]);
    } catch {
      commit.firstParentMissing = true;
      commit.changes = [];
      continue;
    }
    // A shallow boundary can still have its parent object locally (e.g. another branch).
    const diff = git(repository, ["diff-tree", "-r", "--raw", "--numstat", "-z", "--no-abbrev", ...DIFF_OPTIONS, commit.parents[0]!, commit.sha, "--"]);
    const header = ["", "COMMIT", commit.sha, commit.parents.join(" "), commit.author, commit.authorDate, commit.subject, ""].join("\0");
    commit.changes = parseLog(header + diff)[0]!.changes;
  }

  const present = new Set(git(repository, ["ls-tree", "-r", "--name-only", "-z", head]).split("\0").filter(Boolean));
  const paths = new Set(present);
  for (const commit of commits) for (const change of commit.changes) {
    if (change.status === "deleted") paths.add(change.path);
    if (change.status === "renamed") paths.add(change.oldPath!);
  }
  return {
    schema: "tails.map/1", repository, ref, head, commits,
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

/** Read one changed file on demand. Paths are literal, repository-relative Git paths. */
export function readFileHunks(input: string, ref: string, path: string): FileHunk[] {
  const map = readHistoryMap(input, { ref, limit: 1 });
  const commit = map.commits[0]!;
  if (commit.firstParentMissing) throw new TailsInputError(`${commit.sha}: first parent ${commit.parents[0]} is missing; hunks are unavailable`);
  const change = commit.changes.find((c) => c.path === path);
  if (!change || change.binary) return [];
  // With both rename paths Git can detect the rename, including its edited lines.
  const paths = change.oldPath === undefined ? [path] : [change.oldPath, path];
  const patch = git(map.repository, [
    "diff-tree", "--root", "--no-commit-id", "-r", "-p", "--unified=3", ...DIFF_OPTIONS,
    ...(commit.parents.length ? [commit.parents[0]!, commit.sha] : [commit.sha]), "--", ...paths,
  ]);
  const hunks: FileHunk[] = [];
  let hunk: FileHunk | undefined;
  let oldLine = 0, newLine = 0;
  for (const line of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      hunk = { oldStart: Number(header[1]), oldCount: Number(header[2] ?? 1), newStart: Number(header[3]), newCount: Number(header[4] ?? 1), lines: [] };
      oldLine = hunk.oldStart; newLine = hunk.newStart;
      hunks.push(hunk);
    } else if (line.startsWith("diff --git ")) {
      hunk = undefined;
    } else if (hunk && line.startsWith("\\ No newline")) {
      const last = hunk.lines.at(-1);
      if (last) last.noNewline = true;
    } else if (hunk && [" ", "+", "-"].includes(line[0]!)) {
      const kind = line[0] === "+" ? "added" : line[0] === "-" ? "deleted" : "context";
      hunk.lines.push({ kind, text: line.slice(1), oldLine: kind === "added" ? null : oldLine++, newLine: kind === "deleted" ? null : newLine++ });
    }
  }
  return hunks;
}
