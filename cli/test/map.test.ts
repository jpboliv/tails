import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { readFileHunks, readHistoryMap, type HistoryMap } from "../src/history-map.js";
import { cli, git, read, tmp } from "./helpers.js";

function repository(): string {
  const repo = tmp("tails-map-");
  git(repo, "init", "-q", "-b", "main");
  return repo;
}

function commit(repo: string, subject: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", subject);
  return git(repo, "rev-parse", "HEAD");
}

function history(): { repo: string; root: string; modified: string; renamed: string; deleted: string; merged: string } {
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

test("map works without specs and matches diff-tree status and numstat for every first-parent commit", () => {
  const { repo, root, merged } = history();
  const out = tmp();
  const result = cli("map", "--repo", repo, "--out", out);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, join(out, "map.json"));
  const map = JSON.parse(read(join(out, "map.json"))) as HistoryMap;
  assert.equal(map.schema, "tails.map/1");
  assert.equal(map.head, merged);
  assert.equal(map.repository, repo);
  assert.equal(map.ref, "HEAD");
  assert.deepEqual(map.commits.map((c) => c.sha), git(repo, "rev-list", "--first-parent", "HEAD").split("\n"));
  const emptyTree = git(repo, "hash-object", "-t", "tree", "--stdin");
  const statuses = { added: "A", modified: "M", deleted: "D", renamed: "R", copied: "C", "type-changed": "T" };
  for (const c of map.commits) {
    assert.equal(c.id, c.sha);
    assert.equal(c.firstParentMissing, false);
    assert.equal(c.author, "tails");
    assert.equal(c.authorDate, git(repo, "show", "-s", "--format=%aI", c.sha));
    assert.equal(c.subject, git(repo, "show", "-s", "--format=%s", c.sha));
    assert.deepEqual(c.parents, git(repo, "show", "-s", "--format=%P", c.sha).split(" ").filter(Boolean));
    const base = c.parents[0] ?? emptyTree;
    const names = git(repo, "diff-tree", "-r", "-M", "--name-status", base, c.sha).split("\n").filter(Boolean);
    assert.deepEqual(c.changes.map((ch) => [statuses[ch.status], ...(ch.oldPath ? [ch.oldPath] : []), ch.path]), names.map((line) => {
      const [status, ...paths] = line.split("\t");
      return [status![0], ...paths];
    }));
    const stats = git(repo, "diff-tree", "-r", "-M", "--numstat", base, c.sha).split("\n").filter(Boolean);
    assert.equal(c.changes.length, stats.length);
    c.changes.forEach((ch, index) => {
      const [added, deleted] = stats[index]!.split("\t");
      assert.equal(ch.id, `${c.sha}:${ch.path}`);
      assert.equal(ch.binary, added === "-");
      if (ch.binary) {
        assert.ok(!("added" in ch)); assert.ok(!("deleted" in ch));
      } else {
        assert.equal(ch.added, Number(added)); assert.equal(ch.deleted, Number(deleted));
      }
    });
  }
  assert.ok(map.commits.find((c) => c.sha === root)!.changes.every((c) => c.status === "added"));
  assert.equal(map.commits[0]!.parents.length, 2);
  assert.deepEqual(map.commits[0]!.changes.map((c) => c.path), ["side.txt"]);
  assert.deepEqual(map.files, [
    { path: "binary.dat", status: "present" }, { path: "code.txt", status: "deleted" },
    { path: "main.txt", status: "present" }, { path: "remove.txt", status: "deleted" },
    { path: "renamed.txt", status: "present" }, { path: "side.txt", status: "present" },
  ]);
});

test("limit and ref select a bounded range while the tree includes unchanged files", () => {
  const { repo, modified, root } = history();
  const out = tmp();
  const result = cli("map", "--repo", repo, "--ref", modified, "--limit", "1", "--out", out);
  assert.equal(result.code, 0, result.stderr);
  const map = JSON.parse(read(join(out, "map.json"))) as HistoryMap;
  assert.equal(map.head, modified);
  assert.equal(map.ref, modified);
  assert.equal(map.commits.length, 1);
  assert.deepEqual(map.commits[0]!.parents, [root]);
  assert.deepEqual(map.files, [{ path: "code.txt", status: "present" }, { path: "remove.txt", status: "present" }]);
  assert.equal(readHistoryMap(repo, { ref: root }).commits.length, 1);
});

test("shallow history retains the true missing parent and never invents root additions", () => {
  const { repo } = history();
  const clone = join(tmp(), "shallow");
  git(repo, "clone", "-q", "--depth", "2", pathToFileURL(repo).href, clone);
  const map = readHistoryMap(clone);
  const boundary = map.commits.at(-1)!;
  const parent = git(repo, "rev-parse", `${boundary.sha}^`);
  assert.equal(map.commits.length, 2);
  assert.deepEqual(boundary.parents, [parent]);
  assert.equal(boundary.firstParentMissing, true);
  assert.deepEqual(boundary.changes, []);
  assert.throws(() => readFileHunks(clone, boundary.sha, "main.txt"), /first parent .* is missing/);
});

test("unusual filenames survive NUL parsing, rename stats and literal hunk lookup", () => {
  const repo = repository();
  const oldPath = "old\tname\n.txt";
  const newPath = "\nnew\tname.txt";
  const literal = ":(glob)*.txt";
  writeFileSync(join(repo, oldPath), "same\n");
  writeFileSync(join(repo, literal), "old\n");
  commit(repo, "COMMIT");
  git(repo, "mv", oldPath, newPath);
  writeFileSync(join(repo, literal), "new\n");
  const sha = commit(repo, "tabs and newlines");
  const changes = readHistoryMap(repo).commits[0]!.changes;
  assert.ok(changes.some((c) => c.path === newPath && c.oldPath === oldPath && c.status === "renamed" && c.added === 0));
  assert.deepEqual(readFileHunks(repo, sha, literal)[0]!.lines, [
    { kind: "deleted", text: "old", oldLine: 1, newLine: null },
    { kind: "added", text: "new", oldLine: null, newLine: 1 },
  ]);
});

test("hunks match git show with old/new line numbers, root and merge diffs", () => {
  const { repo, root, modified, merged } = history();
  const hunks = readFileHunks(repo, modified, "code.txt");
  const patch = git(repo, "show", "--format=", "--unified=3", modified, "--", "code.txt");
  const body = patch.slice(patch.indexOf("@@ "));
  const rendered = hunks.map((h) => `@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@\n` + h.lines.map((l) => `${l.kind === "added" ? "+" : l.kind === "deleted" ? "-" : " "}${l.text}`).join("\n")).join("\n");
  assert.equal(rendered, body);
  assert.deepEqual(hunks[0]!.lines.map((l) => [l.oldLine, l.newLine]), [[1, 1], [2, null], [null, 2], [3, 3], [4, 4], [5, 5], [null, 6]]);
  assert.deepEqual(readFileHunks(repo, root, "remove.txt")[0]!.lines, [{ kind: "added", text: "remove me", oldLine: null, newLine: 1 }]);
  assert.deepEqual(readFileHunks(repo, merged, "side.txt")[0]!.lines, [{ kind: "added", text: "side", oldLine: null, newLine: 1 }]);
  assert.deepEqual(readFileHunks(repo, merged, "main.txt"), []);
  assert.deepEqual(readFileHunks(repo, "HEAD~2", "binary.dat"), []);
});

test("hunks preserve multiple hunks, deletion line numbers and missing final newline", () => {
  const repo = repository();
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  writeFileSync(join(repo, "file"), lines.join("\n"));
  commit(repo, "root");
  lines[1] = "changed 2"; lines[29] = "changed 30";
  writeFileSync(join(repo, "file"), lines.join("\n"));
  const sha = commit(repo, "two hunks");
  const hunks = readFileHunks(repo, sha, "file");
  assert.equal(hunks.length, 2);
  assert.deepEqual(hunks.flatMap((h) => h.lines).filter((l) => l.kind === "added").map((l) => l.newLine), [2, 30]);
  assert.ok(hunks[1]!.lines.filter((l) => l.kind !== "context").every((l) => l.noNewline));
  unlinkSync(join(repo, "file"));
  const deletion = commit(repo, "delete");
  const removed = readFileHunks(repo, deletion, "file")[0]!;
  assert.equal(removed.newCount, 0);
  assert.ok(removed.lines.every((l, i) => l.oldLine === i + 1 && l.newLine === null));
});

test("copy and type changes retain their status, paths and counts", () => {
  const repo = repository();
  const original = "one\ntwo\nthree\nfour\nfive\nsix\n";
  writeFileSync(join(repo, "source"), original);
  writeFileSync(join(repo, "type"), "file\n");
  commit(repo, "root");
  writeFileSync(join(repo, "copy"), original);
  writeFileSync(join(repo, "source"), original + "seven\n");
  unlinkSync(join(repo, "type")); symlinkSync("source", join(repo, "type"));
  commit(repo, "copy and type");
  const changes = readHistoryMap(repo).commits[0]!.changes;
  assert.ok(changes.some((c) => c.status === "copied" && c.path === "copy" && c.oldPath === "source" && c.added === 0 && c.deleted === 0));
  assert.ok(changes.some((c) => c.status === "type-changed" && c.path === "type"));
});

test("invalid inputs name the input and exit 2; map rejects other commands' flags", () => {
  const repo = repository();
  writeFileSync(join(repo, "file"), "ok"); commit(repo, "root");
  const invalidRepo = tmp();
  for (const [args, named] of [
    [["--repo", invalidRepo], invalidRepo], [["--repo", repo, "--ref", "no-such-ref"], "no-such-ref"],
    ...["0", "1001", "1.5", "1e2", "-1", "NaN", ""].map((n) => [["--repo", repo, "--limit", n], `"${n}"`]),
    [["--repo", repo, "--strict"], "--strict"], [["--repo", repo, "--no-open"], "--no-open"],
    [["--repo", repo, "--ref", "HEAD", "--ref", "main"], "one --ref"],
  ] as [string[], string][]) {
    const result = cli("map", ...args);
    assert.equal(result.code, 2, result.stdout);
    assert.ok(result.stderr.includes(named), result.stderr);
  }
  assert.match(cli("--help").stdout, /tails map/);
  assert.equal(cli("index", "--limit", "1").code, 2);
});

test("home precedence, canonical repo hashing and output safety leave the repository clean", () => {
  const repo = repository();
  writeFileSync(join(repo, "file"), "ok\n"); commit(repo, "root");
  const home = tmp(); const envHome = tmp();
  const previous = process.env.TAILS_HOME;
  process.env.TAILS_HOME = envHome;
  try {
    const leaf = `${basename(repo)}-${createHash("sha256").update(repo).digest("hex").slice(0, 8)}`;
    const explicit = cli("map", "--repo", repo, "--home", home);
    assert.equal(explicit.code, 0, explicit.stderr);
    assert.equal(explicit.stdout, join(home, "maps", leaf, "map.json"));
    assert.ok(!existsSync(join(envHome, "maps")));
    const fromEnv = cli("map", "--repo", repo);
    assert.equal(fromEnv.code, 0, fromEnv.stderr);
    assert.equal(fromEnv.stdout, join(envHome, "maps", leaf, "map.json"));
    const alias = join(tmp(), "alias"); symlinkSync(repo, alias);
    assert.equal(cli("map", "--repo", alias, "--home", home).stdout, explicit.stdout);
    const unsafe = [join(repo, "new", "output"), join(alias, "new", "output")];
    const linkedOut = tmp(); symlinkSync(join(repo, "file"), join(linkedOut, "map.json"));
    unsafe.push(linkedOut);
    for (const out of unsafe) {
      const result = cli("map", "--repo", repo, "--out", out);
      assert.equal(result.code, 2);
      assert.match(result.stderr, /outside repository/);
    }
    assert.equal(cli("map", "--repo", repo, "--home", repo).code, 2);
    assert.equal(read(join(repo, "file")), "ok\n");
    assert.equal(git(repo, "status", "--porcelain"), "");
  } finally {
    if (previous === undefined) delete process.env.TAILS_HOME; else process.env.TAILS_HOME = previous;
  }
});

test("defaults cap at 30 commits and restored paths are present at head", () => {
  const repo = repository();
  writeFileSync(join(repo, "file"), "first\n"); commit(repo, "root");
  unlinkSync(join(repo, "file")); commit(repo, "delete");
  writeFileSync(join(repo, "file"), "restored\n"); commit(repo, "restore");
  for (let i = 0; i < 29; i++) git(repo, "commit", "-q", "--allow-empty", "-m", `empty ${i}`);
  assert.equal(readHistoryMap(repo).commits.length, 30);
  const map = readHistoryMap(repo, { limit: 1000 });
  assert.equal(map.commits.length, 32);
  assert.deepEqual(map.files, [{ path: "file", status: "present" }]);
  mkdirSync(join(repo, "nested"));
  assert.equal(readHistoryMap(join(repo, "nested"), { limit: 1 }).repository, repo);
});

// Test-only validator for every keyword used by this schema. No runtime dependency.
type Schema = { type?: string; const?: unknown; enum?: unknown[]; required?: string[]; properties?: Record<string, Schema>; additionalProperties?: boolean; items?: Schema; minItems?: number; maxItems?: number; minimum?: number; pattern?: string; format?: string; allOf?: Schema[]; anyOf?: Schema[]; not?: Schema; if?: Schema; then?: Schema; else?: Schema };
function validate(value: unknown, schema: Schema): void {
  if (schema.type) assert.ok(schema.type === "array" ? Array.isArray(value) : schema.type === "integer" ? Number.isInteger(value) : schema.type === "object" ? value !== null && typeof value === "object" && !Array.isArray(value) : typeof value === schema.type);
  if ("const" in schema) assert.deepEqual(value, schema.const);
  if (schema.enum) assert.ok(schema.enum.includes(value));
  if (schema.minimum !== undefined) assert.ok((value as number) >= schema.minimum);
  if (schema.pattern) assert.match(value as string, new RegExp(schema.pattern));
  if (schema.format === "date-time") assert.ok(!Number.isNaN(Date.parse(value as string)));
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined) assert.ok(value.length >= schema.minItems);
    if (schema.maxItems !== undefined) assert.ok(value.length <= schema.maxItems);
    if (schema.items) for (const item of value) validate(item, schema.items);
  } else if (typeof value === "object" && value !== null) {
    const object = value as Record<string, unknown>;
    for (const key of schema.required ?? []) assert.ok(key in object, `missing ${key}`);
    for (const [key, item] of Object.entries(object)) {
      if (schema.additionalProperties === false) assert.ok(schema.properties && key in schema.properties, `undocumented ${key}`);
      if (schema.properties?.[key]) validate(item, schema.properties[key]);
    }
  }
  const matches = (s: Schema) => { try { validate(value, s); return true; } catch { return false; } };
  for (const s of schema.allOf ?? []) validate(value, s);
  if (schema.anyOf) assert.ok(schema.anyOf.some(matches));
  if (schema.not) assert.ok(!matches(schema.not));
  if (schema.if) { const branch = matches(schema.if) ? schema.then : schema.else; if (branch) validate(value, branch); }
}

test("map.json documents every key and satisfies its schema, including binary and shallow records", () => {
  const { repo } = history();
  const out = tmp();
  assert.equal(cli("map", "--repo", repo, "--out", out).code, 0);
  const schema = JSON.parse(read(new URL("../../schemas/tails.map-1.schema.json", import.meta.url).pathname)) as Schema;
  const map = JSON.parse(read(join(out, "map.json"))) as HistoryMap;
  validate(map, schema);
  const clone = join(tmp(), "shallow");
  git(repo, "clone", "-q", "--depth", "2", pathToFileURL(repo).href, clone);
  validate(readHistoryMap(clone), schema);
  const undocumented = structuredClone(map);
  Object.assign(undocumented.commits[0]!.changes[0]!, { surprise: true });
  assert.throws(() => validate(undocumented, schema), /undocumented surprise/);
  const binary = structuredClone(map);
  binary.commits.flatMap((c) => c.changes).find((c) => c.binary)!.added = 1;
  assert.throws(() => validate(binary, schema));
  const missing = structuredClone(map);
  delete (missing.commits[0] as Partial<HistoryMap["commits"][number]>).parents;
  assert.throws(() => validate(missing, schema), /missing parents/);
});
