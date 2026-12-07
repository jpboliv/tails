// Fixtures for the map tests, and their comparison with Git (F10). Not a test file itself.
import assert from "node:assert/strict";
import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readCommitHunks, readFileHunks, type FileHunk, type HistoryMap } from "../src/history-map.js";
import { git, tmp } from "./helpers.js";

export const attributesOf = (map: HistoryMap) => ({ tip: map.head, unavailable: map.attributes?.repository === "unavailable" });

export function repository(): string {
  const repo = tmp("tails-map-");
  git(repo, "init", "-q", "-b", "main");
  return repo;
}

export function commit(repo: string, subject: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", subject);
  return git(repo, "rev-parse", "HEAD");
}

export function history(): { repo: string; root: string; modified: string; renamed: string; deleted: string; merged: string } {
  const repo = repository();
  writeFileSync(join(repo, "code.txt"), "one\ntwo\nthree\nfour\nfive\n");
  writeFileSync(join(repo, "remove.txt"), "remove me\n");
  const root = commit(repo, "root");
  writeFileSync(join(repo, "code.txt"), "one\nTWO\nthree\nfour\nfive\nsix\n");
  const modified = commit(repo, "modify");
  git(repo, "mv", "code.txt", "renamed.txt");
  const renamed = commit(repo, "rename");
  unlinkSync(join(repo, "remove.txt"));
  const deleted = commit(repo, "delete");
  writeFileSync(join(repo, "binary.dat"), Buffer.from([1, 0, 2, 255]));
  commit(repo, "binary");
  git(repo, "checkout", "-q", "-b", "side");
  writeFileSync(join(repo, "side.txt"), "side\n");
  commit(repo, "side branch");
  git(repo, "checkout", "-q", "main");
  writeFileSync(join(repo, "main.txt"), "main\n");
  commit(repo, "main branch");
  git(repo, "merge", "-q", "--no-ff", "side", "-m", "merge");
  return { repo, root, modified, renamed, deleted, merged: git(repo, "rev-parse", "HEAD") };
}

/** Run `body` with some environment variables set (or removed, when undefined), then restore them. */
export function withEnv<T>(vars: Record<string, string | undefined>, body: () => T): T {
  const saved = Object.keys(vars).map((key) => [key, process.env[key]] as const);
  const set = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  for (const [key, value] of Object.entries(vars)) set(key, value);
  try {
    return body();
  } finally {
    for (const [key, value] of saved) set(key, value);
  }
}

/** Git without user or system configuration: the reference is Git's default output. */
export const PLAIN_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined };

export function plainGit(repo: string, args: string[], input?: Buffer): Buffer {
  return execFileSync("git", ["-C", repo, ...args], { env: PLAIN_ENV, stdio: "pipe", maxBuffer: 64 << 20, ...(input ? { input } : {}) });
}

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/** The text map.json should hold for a path Git printed with core.quotePath=true (F6). */
export function expectedPath(printed: string): string {
  if (!printed.startsWith('"')) return printed;
  const bytes: number[] = [];
  for (let i = 1; i < printed.length - 1; i++) {
    if (printed[i] !== "\\") { bytes.push(printed.charCodeAt(i)); continue; }
    const next = printed[++i]!;
    if (next >= "0" && next <= "7") { bytes.push(parseInt(printed.slice(i, i + 3), 8)); i += 2; }
    else bytes.push(ESCAPES[next] ?? next.charCodeAt(0));
  }
  const path = Buffer.from(bytes);
  return path[0] !== 0x22 && isUtf8(path) ? path.toString("utf8") : printed;
}

interface GitChange { status: string; path: string; oldPath?: string; oldMode: string; newMode: string; oldBlob: string; newBlob: string; binary: boolean; added: number; deleted: number }

/** One commit's changes as Git reports them, read with a parser independent of Tails. */
function gitChanges(repo: string, base: string, sha: string): GitChange[] {
  const raw = plainGit(repo, ["-c", "core.quotePath=true", "diff-tree", "-r", "-M", "-C", "--raw", "--no-abbrev", base, sha]).toString("utf8").split("\n").filter(Boolean);
  const stats: string[][] = [];
  const tokens = plainGit(repo, ["diff-tree", "-r", "-M", "-C", "--numstat", "-z", base, sha]).toString("latin1").split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const stat = /^\n*(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(tokens[i]!);
    if (!stat) continue;
    if (stat[3] === "") i += 2;
    stats.push([stat[1]!, stat[2]!]);
  }
  assert.equal(stats.length, raw.length);
  return raw.map((line, index) => {
    const [meta, first, second] = line.split("\t");
    const [oldMode, newMode, oldBlob, newBlob, status] = meta!.slice(1).split(" ");
    const [added, deleted] = stats[index]!;
    return {
      status: status!, path: expectedPath(second ?? first!), ...(second === undefined ? {} : { oldPath: expectedPath(first!) }),
      oldMode: oldMode!, newMode: newMode!, oldBlob: oldBlob!, newBlob: newBlob!, binary: added === "-", added: Number(added), deleted: Number(deleted),
    };
  });
}

/** A file version as Git diffs it: a gitlink reads "Subproject commit <sha>". */
function version(repo: string, mode: string, blob: string): string {
  if (/^0+$/.test(blob)) return "";
  if (mode === "160000") return `Subproject commit ${blob}\n`;
  return plainGit(repo, ["cat-file", "blob", blob]).toString("utf8");
}

function versionLines(text: string): { lines: string[]; endsWithNewline: boolean } {
  if (!text) return { lines: [], endsWithNewline: true };
  const lines = text.split("\n");
  const endsWithNewline = lines.at(-1) === "";
  if (endsWithNewline) lines.pop();
  return { lines, endsWithNewline };
}

/** F10: every hunk line against both file versions, and the new version rebuilt from the old. */
export function assertHunksMatch(hunks: FileHunk[], before: string, after: string, typeChange: boolean, label: string): void {
  const old = versionLines(before), now = versionLines(after);
  for (const hunk of hunks) {
    const oldSide = hunk.lines.filter((l) => l.kind !== "added"), newSide = hunk.lines.filter((l) => l.kind !== "deleted");
    assert.equal(oldSide.length, hunk.oldCount, label);
    assert.equal(newSide.length, hunk.newCount, label);
    oldSide.forEach((l, i) => assert.equal(l.oldLine, hunk.oldStart + i, label));
    newSide.forEach((l, i) => assert.equal(l.newLine, hunk.newStart + i, label));
    for (const l of hunk.lines) {
      if (l.kind === "added") assert.equal(l.oldLine, null, label); else assert.equal(old.lines[l.oldLine! - 1], l.text, label);
      if (l.kind === "deleted") assert.equal(l.newLine, null, label); else assert.equal(now.lines[l.newLine! - 1], l.text, label);
      const oldEnd = l.kind !== "added" && l.oldLine === old.lines.length && !old.endsWithNewline;
      const newEnd = l.kind !== "deleted" && l.newLine === now.lines.length && !now.endsWithNewline;
      assert.equal(l.noNewline ?? false, oldEnd || newEnd, label);
    }
  }
  const lines = hunks.flatMap((h) => h.lines);
  if (typeChange) {
    // Git shows a type change as the old file removed, then the new one added.
    assert.deepEqual(lines.filter((l) => l.kind === "deleted").map((l) => l.text), old.lines, label);
    assert.deepEqual(lines.filter((l) => l.kind === "added").map((l) => l.text), now.lines, label);
    return;
  }
  const rebuilt: string[] = [];
  let next = 1;
  for (const hunk of hunks) {
    while (next < (hunk.oldCount === 0 ? hunk.oldStart + 1 : hunk.oldStart)) rebuilt.push(old.lines[next++ - 1]!);
    assert.equal(hunk.newCount === 0 ? hunk.newStart : hunk.newStart - 1, rebuilt.length, label);
    for (const l of hunk.lines) {
      if (l.kind !== "deleted") rebuilt.push(l.text);
      if (l.kind !== "added") next++;
    }
  }
  while (next <= old.lines.length) rebuilt.push(old.lines[next++ - 1]!);
  assert.deepEqual(rebuilt, now.lines, label);
  if (old.lines.length && !lines.some((l) => l.kind !== "added" && l.oldLine === old.lines.length)) {
    assert.equal(now.endsWithNewline, old.endsWithNewline, `${label}: unchanged last line`);
  }
}

const STATUS = { A: "added", M: "modified", D: "deleted", R: "renamed", C: "copied", T: "type-changed" } as Record<string, string>;

/**
 * F10: compare a map with Git, commit by commit: the commit fields, every change (status, both paths,
 * line counts, binary flag), the file list, and the hunks of every text change line by line.
 */
export function assertMatchesGit(repo: string, map: HistoryMap): void {
  const emptyTree = plainGit(repo, ["hash-object", "-t", "tree", "--stdin"], Buffer.alloc(0)).toString().trim();
  const shas = plainGit(repo, ["rev-list", "--first-parent", `--max-count=${map.commits.length}`, map.head]).toString().trim().split("\n");
  assert.deepEqual(map.commits.map((c) => c.sha), shas);
  for (const c of map.commits) {
    const [author, authorDate, subject] = plainGit(repo, ["show", "-s", "--format=%an%x00%aI%x00%s", c.sha]).toString("utf8").trimEnd().split("\0");
    assert.deepEqual([c.id, c.author, c.authorDate, c.subject], [c.sha, author, authorDate, subject]);
    const headers = plainGit(repo, ["cat-file", "commit", c.sha]).toString("utf8").split("\n\n", 1)[0]!;
    assert.deepEqual(c.parents, [...headers.matchAll(/^parent ([0-9a-f]+)$/gm)].map((m) => m[1]));
    const parentMissing = c.parents.length > 0 && (() => {
      try { plainGit(repo, ["cat-file", "-e", `${c.parents[0]}^{commit}`]); return false; } catch { return true; }
    })();
    assert.equal(c.firstParentMissing, parentMissing);
    if (parentMissing) {
      assert.deepEqual(c.changes, []);
      assert.throws(() => readCommitHunks(repo, c.sha, attributesOf(map)), /first parent .* is missing/);
      continue;
    }
    const changes = gitChanges(repo, c.parents[0] ?? emptyTree, c.sha);
    assert.deepEqual(c.changes, changes.map((g) => ({
      id: `${c.sha}:${g.path}`, status: STATUS[g.status[0]!], path: g.path, ...(g.oldPath === undefined ? {} : { oldPath: g.oldPath }),
      binary: g.binary, ...(g.binary ? {} : { added: g.added, deleted: g.deleted }),
    })), `changes of ${c.sha}`);
    const hunks = readCommitHunks(repo, c.sha, attributesOf(map));
    assert.deepEqual([...hunks.keys()], changes.map((g) => g.path));
    for (const g of changes) {
      const label = `${c.sha} ${g.status} ${g.path}`;
      const fileHunks = hunks.get(g.path)!;
      assert.deepEqual(readFileHunks(repo, c.sha, g.path, attributesOf(map)), fileHunks, label);
      if (g.binary) assert.deepEqual(fileHunks, [], label);
      else assertHunksMatch(fileHunks, version(repo, g.oldMode, g.oldBlob), version(repo, g.newMode, g.newBlob), g.status === "T", label);
    }
  }
  const present = plainGit(repo, ["-c", "core.quotePath=true", "ls-tree", "-r", "--name-only", map.head]).toString("utf8").split("\n").filter(Boolean).map(expectedPath);
  const gone = map.commits.flatMap((c) => c.changes.flatMap((ch) => ch.status === "deleted" ? [ch.path] : ch.status === "renamed" ? [ch.oldPath!] : []));
  assert.deepEqual(map.files, [...new Set([...present, ...gone])].sort().map((path) => ({ path, status: present.includes(path) ? "present" : "deleted" })));
}
