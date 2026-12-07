import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { readFileHunks, readHistoryMap, type HistoryMap } from "../src/history-map.js";
import type { HunkFile } from "../src/map-site.js";
import { validate, type Schema } from "./map-schema.js";
import { cli, git, read, tmp } from "./helpers.js";
import { assertMatchesGit, attributesOf, commit, history, repository } from "./map-helpers.js";

test("map works without specs and matches diff-tree status and numstat for every first-parent commit", () => {
  const { repo, root, merged } = history();
  const out = tmp();
  const result = cli("map", "--repo", repo, "--out", out, "--no-serve");
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, `${join(out, "map.json")}\n${join(out, "site", "index.html")}`);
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
  assertMatchesGit(repo, map); // F10
});

test("limit and ref select a bounded range while the tree includes unchanged files", () => {
  const { repo, modified, root } = history();
  const out = tmp();
  const result = cli("map", "--repo", repo, "--ref", modified, "--limit", "1", "--out", out, "--no-serve");
  assert.equal(result.code, 0, result.stderr);
  const map = JSON.parse(read(join(out, "map.json"))) as HistoryMap;
  assert.equal(map.head, modified);
  assert.equal(map.ref, modified);
  assert.equal(map.commits.length, 1);
  assert.deepEqual(map.commits[0]!.parents, [root]);
  assert.deepEqual(map.files, [{ path: "code.txt", status: "present" }, { path: "remove.txt", status: "present" }]);
  assertMatchesGit(repo, map); // F10
  const rootMap = readHistoryMap(repo, { ref: root });
  assert.equal(rootMap.commits.length, 1);
  assertMatchesGit(repo, rootMap); // F10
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
  assert.throws(() => readFileHunks(clone, boundary.sha, "main.txt", attributesOf(map)), /first parent .* is missing/);
  assertMatchesGit(clone, map); // F10
  // A boundary whose parent arrived through another branch is diffed against that parent.
  git(repo, "branch", "other", parent);
  git(clone, "fetch", "-q", "--depth", "1", "origin", "other");
  const fetched = readHistoryMap(clone);
  assert.equal(fetched.commits.find((c) => c.sha === boundary.sha)!.firstParentMissing, false);
  assertMatchesGit(clone, fetched); // F10
});

test("unusual filenames survive NUL parsing, rename stats and literal hunk lookup", () => {
  const repo = repository();
  const oldPath = "old\tname\n.txt";
  const newPath = "\nnew\tname.txt";
  const literal = ":(glob)*.txt";
  writeFileSync(join(repo, oldPath), "same\n");
  writeFileSync(join(repo, literal), "old\n");
  // F10: spaces, non-ASCII characters, quotes and backslashes too.
  mkdirSync(join(repo, "dir with space"));
  writeFileSync(join(repo, "dir with space", "ñandú é.txt"), "uno\ndos\ntres\n");
  writeFileSync(join(repo, "with space.txt"), "a b\n");
  writeFileSync(join(repo, 'quote "q" \\ back.txt'), "q\n");
  commit(repo, "COMMIT");
  git(repo, "mv", oldPath, newPath);
  writeFileSync(join(repo, literal), "new\n");
  git(repo, "mv", join("dir with space", "ñandú é.txt"), "café ünïcode.txt");
  writeFileSync(join(repo, "café ünïcode.txt"), "uno\nDOS\ntres\n");
  writeFileSync(join(repo, "with space.txt"), "a  b\n");
  writeFileSync(join(repo, 'quote "q" \\ back.txt'), "Q\n");
  const sha = commit(repo, "tabs and newlines");
  const map = readHistoryMap(repo);
  const changes = map.commits[0]!.changes;
  assert.ok(changes.some((c) => c.path === newPath && c.oldPath === oldPath && c.status === "renamed" && c.added === 0));
  assert.ok(changes.some((c) => c.path === "café ünïcode.txt" && c.oldPath === "dir with space/ñandú é.txt" && c.status === "renamed" && c.added === 1));
  assert.deepEqual(readFileHunks(repo, sha, literal, attributesOf(map))[0]!.lines, [
    { kind: "deleted", text: "old", oldLine: 1, newLine: null },
    { kind: "added", text: "new", oldLine: null, newLine: 1 },
  ]);
  assertMatchesGit(repo, map); // F10
});

test("hunks match git show with old/new line numbers, root and merge diffs", () => {
  const { repo, root, modified, merged } = history();
  const hunks = readFileHunks(repo, modified, "code.txt", { tip: merged });
  const patch = git(repo, "show", "--format=", "--unified=3", modified, "--", "code.txt");
  const body = patch.slice(patch.indexOf("@@ "));
  const rendered = hunks.map((h) => `@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@\n` + h.lines.map((l) => `${l.kind === "added" ? "+" : l.kind === "deleted" ? "-" : " "}${l.text}`).join("\n")).join("\n");
  assert.equal(rendered, body);
  assert.deepEqual(hunks[0]!.lines.map((l) => [l.oldLine, l.newLine]), [[1, 1], [2, null], [null, 2], [3, 3], [4, 4], [5, 5], [null, 6]]);
  assert.deepEqual(readFileHunks(repo, root, "remove.txt", { tip: merged })[0]!.lines, [{ kind: "added", text: "remove me", oldLine: null, newLine: 1 }]);
  assert.deepEqual(readFileHunks(repo, merged, "side.txt", { tip: merged })[0]!.lines, [{ kind: "added", text: "side", oldLine: null, newLine: 1 }]);
  assert.deepEqual(readFileHunks(repo, merged, "main.txt", { tip: merged }), []);
  assert.deepEqual(readFileHunks(repo, "HEAD~2", "binary.dat", { tip: merged }), []);
});

test("hunks preserve multiple hunks, deletion line numbers and missing final newline", () => {
  const repo = repository();
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  writeFileSync(join(repo, "file"), lines.join("\n"));
  commit(repo, "root");
  lines[1] = "changed 2"; lines[29] = "changed 30";
  writeFileSync(join(repo, "file"), lines.join("\n"));
  const sha = commit(repo, "two hunks");
  const hunks = readFileHunks(repo, sha, "file", { tip: sha });
  assert.equal(hunks.length, 2);
  assert.deepEqual(hunks.flatMap((h) => h.lines).filter((l) => l.kind === "added").map((l) => l.newLine), [2, 30]);
  assert.ok(hunks[1]!.lines.filter((l) => l.kind !== "context").every((l) => l.noNewline));
  unlinkSync(join(repo, "file"));
  const deletion = commit(repo, "delete");
  const removed = readFileHunks(repo, deletion, "file", { tip: deletion })[0]!;
  assert.equal(removed.newCount, 0);
  assert.ok(removed.lines.every((l, i) => l.oldLine === i + 1 && l.newLine === null));
  assertMatchesGit(repo, readHistoryMap(repo)); // F10
});

test("copy and type changes retain their status, paths and counts", () => {
  const repo = repository();
  const original = "one\ntwo\nthree\nfour\nfive\nsix\n";
  writeFileSync(join(repo, "source"), original);
  writeFileSync(join(repo, "type"), "file\n");
  writeFileSync(join(repo, "mode.sh"), "echo hi\n");
  const root = commit(repo, "root");
  writeFileSync(join(repo, "copy"), original);
  writeFileSync(join(repo, "source"), original + "seven\n");
  unlinkSync(join(repo, "type")); symlinkSync("source", join(repo, "type"));
  chmodSync(join(repo, "mode.sh"), 0o755);
  git(repo, "add", "-A");
  git(repo, "update-index", "--add", "--cacheinfo", `160000,${root},sub`);
  git(repo, "commit", "-q", "-m", "copy, type, mode and gitlink");
  const map = readHistoryMap(repo);
  const changes = map.commits[0]!.changes;
  assert.ok(changes.some((c) => c.status === "copied" && c.path === "copy" && c.oldPath === "source" && c.added === 0 && c.deleted === 0));
  assert.ok(changes.some((c) => c.status === "type-changed" && c.path === "type"));
  // F2: an exact copy of a source edited in the same commit has no hunks of its own.
  assert.deepEqual(readFileHunks(repo, "HEAD", "copy", attributesOf(map)), []);
  assert.equal(readFileHunks(repo, "HEAD", "type", attributesOf(map)).length, 2);
  assertMatchesGit(repo, map); // F10
});

test("invalid inputs name the input and exit 2; map rejects other commands' flags", () => {
  const repo = repository();
  writeFileSync(join(repo, "file"), "ok"); commit(repo, "root");
  const invalidRepo = tmp();
  for (const [args, named] of [
    [["--repo", invalidRepo], invalidRepo], [["--repo", repo, "--ref", "no-such-ref"], "no-such-ref"],
    // F1: `--limit=<n>` hands every value to Tails, including "-1".
    ...["0", "1001", "1.5", "1e2", "-1", "NaN", ""].map((n) => [["--repo", repo, `--limit=${n}`], `"${n}"`]),
    // F1: a separate "-1" never reaches Tails; strict parseArgs rejects it and names --limit.
    [["--repo", repo, "--limit", "-1"], "--limit"],
    [["--repo", repo, "--strict"], "--strict"],
    [["--repo", repo, "--ref", "HEAD", "--ref", "main"], "one --ref"],
  ] as [string[], string][]) {
    const result = cli("map", ...args);
    assert.equal(result.code, 2, result.stdout);
    assert.ok(result.stderr.includes(named), result.stderr);
  }
  assert.match(cli("--help").stdout, /tails map/);
  // F11: the usage text names the default output folder and where Tails home comes from.
  assert.match(cli("--help").stdout, /Without --out, map\.json goes to <Tails home>\/maps\/<repo folder>-<hash>\/\. Tails home is --home,\s+then \$TAILS_HOME, then ~\/tails-documentation/);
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
    const explicit = cli("map", "--repo", repo, "--home", home, "--no-serve");
    assert.equal(explicit.code, 0, explicit.stderr);
    assert.equal(explicit.stdout, `${join(home, "maps", leaf, "map.json")}\n${join(home, "maps", leaf, "site", "index.html")}`);
    assert.ok(!existsSync(join(envHome, "maps")));
    const fromEnv = cli("map", "--repo", repo, "--no-serve");
    assert.equal(fromEnv.code, 0, fromEnv.stderr);
    assert.equal(fromEnv.stdout, `${join(envHome, "maps", leaf, "map.json")}\n${join(envHome, "maps", leaf, "site", "index.html")}`);
    const alias = join(tmp(), "alias"); symlinkSync(repo, alias);
    assert.equal(cli("map", "--repo", alias, "--home", home, "--no-serve").stdout, explicit.stdout);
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

test("F3: a dangling symlink or a hard link planted at map.json never leads a write into the repository", () => {
  const repo = repository();
  writeFileSync(join(repo, "file"), "ok\n"); commit(repo, "root");
  const leaf = `${basename(repo)}-${createHash("sha256").update(repo).digest("hex").slice(0, 8)}`;
  // A dangling symlink, through --out and through the default folder: refused.
  const dangling = tmp(); symlinkSync(join(repo, "planted.json"), join(dangling, "map.json"));
  const home = tmp(); mkdirSync(join(home, "maps", leaf), { recursive: true });
  symlinkSync(join(repo, "planted.json"), join(home, "maps", leaf, "map.json"));
  for (const args of [["--out", dangling], ["--home", home]]) {
    const result = cli("map", "--repo", repo, ...args);
    assert.equal(result.code, 2, result.stdout);
    assert.match(result.stderr, /map\.json is a symbolic link to a missing path/);
  }
  // An unrelated hard link is refused. A hard-linked Tails document can be replaced safely.
  const linked = tmp(); linkSync(join(repo, "file"), join(linked, "map.json"));
  const result = cli("map", "--repo", repo, "--out", linked, "--no-serve");
  assert.equal(result.code, 2, result.stderr);
  assert.ok(result.stderr.includes(join(linked, "map.json")));
  assert.deepEqual(readdirSync(linked), ["map.json"]);
  assert.equal(statSync(join(repo, "file")).nlink, 2);
  const valid = tmp(), external = join(tmp(), "previous.json");
  assert.equal(cli("map", "--repo", repo, "--out", valid, "--no-serve").code, 0);
  linkSync(join(valid, "map.json"), external);
  const original = read(external);
  assert.equal(cli("map", "--repo", repo, "--out", valid, "--no-serve").code, 0);
  assert.equal(statSync(external).nlink, 1);
  assert.equal(read(external), original);
  assert.equal(read(join(repo, "file")), "ok\n");
  assert.ok(!existsSync(join(repo, "planted.json")));
  assert.equal(git(repo, "status", "--porcelain"), "");
});

test("F9: a dangling --out symlink, an unusable --out and an empty repository give clear errors", () => {
  const repo = repository();
  writeFileSync(join(repo, "file"), "ok\n"); commit(repo, "root");
  const parent = tmp(); const out = join(parent, "out"); symlinkSync(join(parent, "missing"), out);
  const dangling = cli("map", "--repo", repo, "--out", out);
  assert.equal(dangling.code, 2);
  assert.equal(dangling.stderr, `tails: ${out} is a symbolic link to a missing path, and tails map does not follow it; remove the link or choose another --out`);
  const file = join(tmp(), "file"); writeFileSync(file, "x");
  const blocked = cli("map", "--repo", repo, "--out", join(file, "sub"));
  assert.equal(blocked.code, 2);
  assert.match(blocked.stderr, /^tails: .*\/file\/sub: cannot write map\.json there \(.*\); choose another --out$/);
  const empty = repository();
  const none = cli("map", "--repo", empty, "--out", tmp());
  assert.equal(none.code, 2);
  assert.equal(none.stderr, `tails: ${empty}: no commits yet on branch "main"; there is no history to map`);
});

test("F3: a link planted at site/ or inside an old site never leads a write into the repository", () => {
  const repo = repository();
  writeFileSync(join(repo, "file"), "ok\n"); commit(repo, "root");
  writeFileSync(join(repo, "file"), "ok\nmore\n"); commit(repo, "edit");
  // A link at site/ into the repository: refused before anything is written.
  const intoRepo = tmp(); symlinkSync(repo, join(intoRepo, "site"));
  const refused = cli("map", "--repo", repo, "--out", intoRepo, "--no-serve");
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /\/site: map output must be outside repository/);
  assert.deepEqual(readdirSync(intoRepo), ["site"]);
  // A link at site/ is foreign output even when its target is outside the checkout.
  const elsewhere = tmp(); writeFileSync(join(elsewhere, "keep.txt"), "keep\n");
  const linked = tmp(); symlinkSync(elsewhere, join(linked, "site"));
  assert.equal(cli("map", "--repo", repo, "--out", linked, "--no-serve").code, 2);
  assert.ok(lstatSync(join(linked, "site")).isSymbolicLink());
  assert.deepEqual(readdirSync(elsewhere), ["keep.txt"]);
  // Links inside an old site go with it, unfollowed, and nothing stale stays.
  const old = tmp();
  assert.equal(cli("map", "--repo", repo, "--out", old, "--ref", "HEAD^", "--no-serve").code, 0);
  unlinkSync(join(old, "site", "index.html"));
  symlinkSync(join(repo, "file"), join(old, "site", "index.html"));
  linkSync(join(repo, "file"), join(old, "site", "hunks", "stale.json"));
  symlinkSync(repo, join(old, "site", "src"));
  assert.equal(cli("map", "--repo", repo, "--out", old, "--no-serve").code, 0);
  assert.ok(lstatSync(join(old, "site", "index.html")).isFile());
  assert.ok(lstatSync(join(old, "site", "src")).isDirectory());
  assert.ok(!existsSync(join(old, "site", "hunks", "stale.json")));
  assert.deepEqual(readdirSync(old), ["map.json", "site"]);
  assert.equal(read(join(repo, "file")), "ok\nmore\n");
  assert.equal(statSync(join(repo, "file")).nlink, 1);
  assert.equal(git(repo, "status", "--porcelain"), "");
});

test("tails map accepts --port, --no-open and --no-serve, and names a bad --port", () => {
  const repo = repository();
  writeFileSync(join(repo, "file"), "ok\n"); commit(repo, "root");
  const out = tmp();
  const result = cli("map", "--repo", repo, "--out", out, "--port", "4999", "--no-open", "--no-serve");
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, `${join(out, "map.json")}\n${join(out, "site", "index.html")}`);
  assert.deepEqual(readdirSync(join(out, "site")).sort(), [".tails-map-site", "hunks", "index.html"]);
  for (const port of ["http", "-1", "65536", "1.5"]) {
    const bad = cli("map", "--repo", repo, "--out", out, "--no-serve", `--port=${port}`);
    assert.equal(bad.code, 2);
    assert.equal(bad.stderr, `tails: --port must be a port number, got "${port}"`);
  }
});

test("without --no-serve, tails map serves the site on 127.0.0.1, on the next port when one is taken", { timeout: 60_000 }, async () => {
  const repo = repository();
  writeFileSync(join(repo, "file"), "one\n"); commit(repo, "root");
  writeFileSync(join(repo, "file"), "two\n"); const sha = commit(repo, "edit");
  const out = tmp();
  const taken = createServer();
  await new Promise<void>((ok) => taken.listen(0, "127.0.0.1", ok));
  const port = (taken.address() as AddressInfo).port;
  // A real process, so the server it leaves running ends with it. --no-open keeps the browser closed.
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)), "map", "--repo", repo, "--out", out, "--no-open", "--port", String(port)], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    const lines = await new Promise<string[]>((ok, fail) => {
      let stdout = "", stderr = "";
      child.stdout.on("data", (d: Buffer) => { stdout += d; if (/\(Ctrl\+C to stop\)\n/.test(stdout)) ok(stdout.trim().split("\n")); });
      child.stderr.on("data", (d: Buffer) => (stderr += d));
      child.on("exit", (code) => fail(new Error(`tails map exited with ${code}: ${stderr}`)));
    });
    assert.deepEqual(lines.slice(0, 2), [join(out, "map.json"), join(out, "site", "index.html")]);
    const address = /^tails map: open (http:\/\/127\.0\.0\.1:(\d+)\/) \(Ctrl\+C to stop\)$/.exec(lines[2] ?? "");
    assert.ok(address, lines.join("\n"));
    assert.ok(Number(address[2]) > port && Number(address[2]) <= port + 19, `port ${port} is taken, so tails map moves on`);
    const index = await fetch(address[1]!);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /<title>Map of /);
    const hunk = (await (await fetch(`${address[1]}hunks/${sha}/0.json`)).json()) as HunkFile;
    assert.deepEqual([hunk.path, hunk.diff, hunk.source], ["file", "text", `src/${sha}/0.html`]);
    assert.equal((await fetch(`${address[1]}${hunk.source}`)).status, 200);
  } finally {
    child.kill();
    await new Promise<void>((ok) => taken.close(() => ok()));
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
  assertMatchesGit(repo, map); // F10
  mkdirSync(join(repo, "nested"));
  assert.equal(readHistoryMap(join(repo, "nested"), { limit: 1 }).repository, repo);
});

test("map.json documents every key and satisfies its schema, including binary and shallow records", () => {
  const { repo } = history();
  const out = tmp();
  assert.equal(cli("map", "--repo", repo, "--out", out, "--no-serve").code, 0);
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

test("F8: the test validator fails on a schema keyword, type or format that it does not implement", () => {
  const { repo } = history();
  const map = readHistoryMap(repo);
  const schema = JSON.parse(read(new URL("../../schemas/tails.map-1.schema.json", import.meta.url).pathname)) as Schema;
  validate(map, schema);
  const unique = structuredClone(schema) as Schema & { properties: { files: Schema & { uniqueItems?: boolean } } };
  unique.properties.files.uniqueItems = true;
  assert.throws(() => validate(map, unique), /#\/properties\/files: the test validator does not implement "uniqueItems"/);
  const deep = structuredClone(schema);
  Object.assign(deep.properties!.commits!.items!.properties!.changes!.items!.allOf![0]!.then!, { minProperties: 1 });
  assert.throws(() => validate(map, deep), /does not implement "minProperties"/);
  const format = structuredClone(schema);
  format.properties!.head!.format = "uri";
  assert.throws(() => validate(map, format), /does not implement format "uri"/);
});

test("the schema validator requires own properties and rejects false subschemas explicitly", () => {
  assert.throws(() => validate({}, { required: ["constructor"] }), /missing constructor/);
  assert.throws(() => validate({ constructor: "mine" }, { properties: {}, additionalProperties: false }), /undocumented constructor/);
  assert.throws(() => validate({ value: 1 }, JSON.parse('{"properties":{"value":false}}')), /requires an object schema/);
  assert.throws(() => validate({}, JSON.parse('{"not":false}')), /requires an object schema/);
});

test("the hunk schema validates text, binary, file-too-large and commit-too-large fixtures", () => {
  const schema = JSON.parse(read(new URL("../../schemas/tails.map-hunks-1.schema.json", import.meta.url).pathname)) as Schema;
  const base = { schema: "tails.map-hunks/1", commit: "a".repeat(40), change: 0, path: "src/app.ts", status: "modified" };
  const text = { ...base, diff: "text", binary: false, added: 1, deleted: 1, source: `src/${base.commit}/0.html`,
    hunks: [{ oldStart: 1, oldCount: 2, newStart: 1, newCount: 2, lines: [
      { kind: "context", text: "same", oldLine: 1, newLine: 1 },
      { kind: "deleted", text: "old", oldLine: 2, newLine: null },
      { kind: "added", text: "new", oldLine: null, newLine: 2, noNewline: true },
    ] }] };
  const binary = { ...base, binary: true, diff: "binary" };
  const over = { ...base, binary: false, diff: "too-large", added: 20, deleted: 1 };
  const commitOver = { ...over, diff: "commit-too-large" };
  for (const file of [text, binary, over, commitOver]) validate(file, schema);
  for (const bad of [{ ...binary, hunks: [] }, { ...binary, added: 1 }, { ...over, hunks: [] }, { ...commitOver, deleted: undefined },
    { ...text, hunks: undefined }, { ...text, oldPath: "foreign" }, { ...text, status: "renamed" },
    { ...text, hunks: [{ ...text.hunks[0], lines: [{ kind: "added", text: "", oldLine: 1, newLine: 1 }] }] }]) {
    assert.throws(() => validate(JSON.parse(JSON.stringify(bad)), schema));
  }
});

test("the map README states the 20-port retry bound and highest port", () => {
  const readme = read(new URL("../../README.md", import.meta.url).pathname);
  assert.match(readme, /up to 20 consecutive ports[^.]*65535/s);
});

test("the map README gives the exact preview address and same-port forwarding instructions", () => {
  const guide = read(fileURLToPath(new URL("../../README.md", import.meta.url))).replace(/\s+/g, " ");
  assert.match(guide, /only `http:\/\/127\.0\.0\.1:<port>\/`/);
  assert.match(guide, /forward the same port number and open .*?`127\.0\.0\.1`/);
});

test("the benchmark uses TAILS_BENCH_DIR for its temporary fixture and documents both reference runs", () => {
  const dir = tmp(), watch = join(dir, "watch.mjs"), seen = join(dir, "path");
  // Stop at fixture creation, before fast-import and the 20 Chromium launches.
  writeFileSync(watch, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
    const original = fs.mkdtempSync;
    fs.mkdtempSync = (prefix, ...args) => {
      if (String(prefix).endsWith("tails-map-bench-")) {
        fs.writeFileSync(${JSON.stringify(seen)}, prefix);
        throw new Error("benchmark fixture observed");
      }
      return original(prefix, ...args);
    };
    syncBuiltinESMExports();`);
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(watch).href,
    fileURLToPath(new URL("../../bench/map.mjs", import.meta.url))], {
    cwd: dir, env: { ...process.env, TAILS_BENCH_DIR: "disk" }, encoding: "utf8",
  });
  assert.match(result.stderr, /benchmark fixture observed/);
  assert.equal(read(seen), join(dir, "disk", "tails-map-bench-"));
  const doc = read(fileURLToPath(new URL("../../README.md", import.meta.url))).replace(/\s+/g, " ");
  assert.match(doc, /tmpfs/);
  assert.match(doc, /page cache evicted, p50 was 639 ms and the maximum was 670 ms/);
});
