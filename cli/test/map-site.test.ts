// The tails map site: escaping, the hunk file layout, both size caps and how many Git processes it starts.
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { GitOutputTooLargeError, readCommitHunks, readFileHunks, readHistoryMap, type HistoryMap } from "../src/history-map.js";
import * as historyReader from "../src/history-map.js";
import { DIFF_LIMIT, gitIn, hasSource, hunkPath, pathBytes, renderMapSite, SOURCE_LIMIT, sourcePath, type GitRunner, type HunkFile } from "../src/map-site.js";
import { esc, page } from "../src/html.js";
import { validate } from "./map-schema.js";
import { git, tmp } from "./helpers.js";
import { attributesOf, commit, history, plainGit, repository, withEnv } from "./map-helpers.js";

const hunkFile = (site: Map<string, string>, sha: string, index: number): HunkFile => JSON.parse(site.get(hunkPath(sha, index))!) as HunkFile;
const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;

function validateHunkFiles(...files: HunkFile[]): void {
  const schema = JSON.parse(readFileSync(new URL("../../schemas/tails.map-hunks-1.schema.json", import.meta.url), "utf8"));
  for (const file of files) validate(file, schema);
}

test("paths, subjects, author names and file content render as text, in the page and in its data", () => {
  const repo = repository();
  const dir = 'dir "<b>"';
  const name = "<script>alert('path')<!--.txt";
  const path = `${dir}/${name}`;
  mkdirSync(join(repo, dir));
  writeFileSync(join(repo, path), 'safe\n</div><script>alert("content")</script>\n');
  commit(repo, "root");
  writeFileSync(join(repo, path), 'changed\n</div><script>alert("content")</script>\n');
  git(repo, "add", "-A");
  const subject = '<script>alert("subject")</script> & </script>';
  git(repo, "commit", "-q", "--author", `Eve & "Mallory" O'Neil <eve@example.invalid>`, "-m", subject);
  const map = readHistoryMap(repo);
  const sha = map.commits[0]!.sha;
  const site = renderMapSite(map);
  const index = site.get("index.html")!;
  // The page's own four script elements, and no other.
  assert.equal(count(index, /<script\b/g), 4);
  assert.equal(count(index, /<\/script>/g), 4);
  assert.ok(!index.includes("<script>alert"));
  assert.ok(index.includes(`<span class="subj">&lt;script&gt;alert(&quot;subject&quot;)&lt;/script&gt; &amp; &lt;/script&gt;</span>`));
  assert.ok(index.includes(`<span class="who">Eve &amp; &quot;Mallory&quot; O'Neil</span>`));
  // The data for the page script keeps every string whole, and no "<" reaches the HTML parser.
  const json = /<script type="application\/json" id="map-data">([\s\S]*?)<\/script>/.exec(index)![1]!;
  assert.ok(!json.includes("<"));
  const data = JSON.parse(json) as { commits: { subject: string; changes: { path: string }[] }[]; files: { path: string }[] };
  assert.equal(data.commits[0]!.subject, subject);
  assert.deepEqual(data.commits[0]!.changes.map((c) => c.path), [path]);
  assert.deepEqual(data.files.map((f) => f.path), [path]);
  // The first parent's version: the path in the title, breadcrumb and heading, and every line, escaped.
  const source = site.get(sourcePath(sha, 0))!;
  assert.equal(count(source, /<script\b/g), 2);
  assert.ok(!source.includes("<script>alert") && !source.includes("<b>"));
  assert.ok(source.includes(`<title>${esc(path)} before ${sha.slice(0, 7)} · tails</title>`));
  assert.ok(source.includes(`<h1 class="src-path">${esc(path)}</h1>`));
  assert.ok(source.includes(`<span>&lt;/div&gt;&lt;script&gt;alert(&quot;content&quot;)&lt;/script&gt;</span>`));
  assert.ok(source.includes(`${esc(subject)}, at its first parent`));
  // The hunk file is JSON: the page writes its text with textContent.
  assert.equal(hunkFile(site, sha, 0).hunks![0]!.lines.find((l) => l.kind === "deleted")!.text, "safe");
});

test("one hunk file per changed file of each commit, and a source page for each file with a first-parent version", () => {
  const { repo, modified, renamed, deleted } = history();
  const map = readHistoryMap(repo);
  const site = renderMapSite(map);
  const expected = ["index.html"];
  for (const c of map.commits) c.changes.forEach((ch, i) => {
    expected.push(hunkPath(c.sha, i));
    if (hasSource(c, ch)) expected.push(sourcePath(c.sha, i));
  });
  assert.deepEqual([...site.keys()].sort(), expected.sort());
  // Modified, renamed and deleted text files have a source page; added and binary files do not.
  assert.deepEqual(expected.filter((p) => p.startsWith("src/")).sort(), [sourcePath(modified, 0), sourcePath(renamed, 0), sourcePath(deleted, 0)].sort());
  for (const c of map.commits) {
    const hunks = readCommitHunks(repo, c.sha, attributesOf(map));
    c.changes.forEach((ch, i) => {
      const file = hunkFile(site, c.sha, i);
      assert.deepEqual(
        { commit: file.commit, change: file.change, path: file.path, oldPath: file.oldPath, status: file.status, binary: file.binary, added: file.added, deleted: file.deleted },
        { commit: c.sha, change: i, path: ch.path, oldPath: ch.oldPath, status: ch.status, binary: ch.binary, added: ch.added, deleted: ch.deleted },
      );
      assert.equal(file.schema, "tails.map-hunks/1");
      assert.equal(file.source, hasSource(c, ch) ? sourcePath(c.sha, i) : undefined);
      if (ch.binary) {
        assert.equal(file.diff, "binary");
        assert.equal(file.hunks, undefined);
      } else {
        assert.equal(file.diff, "text");
        assert.deepEqual(file.hunks, hunks.get(ch.path));
      }
    });
  }
  // A removed line's number links to the same line of the first parent's version.
  const edit = hunkFile(site, modified, 0);
  const removed = edit.hunks![0]!.lines.find((l) => l.kind === "deleted")!;
  assert.deepEqual([removed.oldLine, removed.text], [2, "two"]);
  assert.ok(site.get(edit.source!)!.includes(`<div class="ln" id="L2"><a class="n" href="#L2" aria-label="Line 2">2</a><span>two</span></div>`));
  assert.equal(count(site.get(edit.source!)!, /<div class="ln"/g), 5);
  // A rename keeps both paths; the source page is the old path at the first parent.
  const rename = hunkFile(site, renamed, 0);
  assert.deepEqual([rename.status, rename.oldPath, rename.path, rename.hunks], ["renamed", "code.txt", "renamed.txt", []]);
  assert.ok(site.get(rename.source!)!.includes(`<h1 class="src-path">code.txt</h1>`));
  assert.ok(site.get(sourcePath(deleted, 0))!.includes(`<span>remove me</span>`));
});

test("source pages stop at 512 KiB: a larger first-parent version gets a page that says it is too large", () => {
  const repo = repository();
  const line = `${"x".repeat(63)}\n`;
  const atLimit = line.repeat(SOURCE_LIMIT / line.length);
  assert.equal(Buffer.byteLength(atLimit), SOURCE_LIMIT);
  writeFileSync(join(repo, "at-limit.txt"), atLimit);
  writeFileSync(join(repo, "over-limit.txt"), `${atLimit}y`);
  commit(repo, "root");
  writeFileSync(join(repo, "at-limit.txt"), `${atLimit}more\n`);
  writeFileSync(join(repo, "over-limit.txt"), `${atLimit}y\nmore\n`);
  const sha = commit(repo, "edit both");
  const map = readHistoryMap(repo);
  const site = renderMapSite(map);
  assert.deepEqual(map.commits[0]!.changes.map((c) => c.path), ["at-limit.txt", "over-limit.txt"]);
  const shown = site.get(sourcePath(sha, 0))!;
  assert.equal(count(shown, /<div class="ln"/g), SOURCE_LIMIT / line.length);
  assert.ok(!shown.includes("data-too-large"));
  const tooLarge = site.get(sourcePath(sha, 1))!;
  assert.equal(count(tooLarge, /<div class="ln"/g), 0);
  assert.match(tooLarge, /<p class="note" data-too-large><strong>File too large\.<\/strong> This version is 513 KiB\. Tails shows files up to 512 KiB\.<\/p>/);
  // The removed-line link of the large file still lands on a page.
  assert.equal(hunkFile(site, sha, 1).source, sourcePath(sha, 1));
});

test("a file diff above 1 MiB shows as too large with its line counts", () => {
  const repo = repository();
  writeFileSync(join(repo, "small.txt"), "small\n");
  commit(repo, "root");
  const line = `${"z".repeat(98)}\n`; // 98 characters, a sign and a newline: 100 bytes of diff
  writeFileSync(join(repo, "fits.txt"), line.repeat(10_000));
  writeFileSync(join(repo, "big.txt"), line.repeat(11_000));
  const sha = commit(repo, "two large files");
  const site = renderMapSite(readHistoryMap(repo));
  const big = hunkFile(site, sha, 0), fits = hunkFile(site, sha, 1);
  assert.deepEqual([big.path, big.diff, big.added, big.deleted, big.hunks], ["big.txt", "too-large", 11_000, 0, undefined]);
  assert.ok(11_000 * 100 > DIFF_LIMIT);
  assert.deepEqual([fits.path, fits.diff, fits.hunks![0]!.lines.length], ["fits.txt", "text", 10_000]);
  assert.ok(10_000 * 100 + 32 < DIFF_LIMIT);
  validateHunkFiles(big);
});

test("a small file opens beside a real patch above 64 MiB, from both the page and the standalone reader", () => {
  const repo = repository();
  writeFileSync(join(repo, "small.txt"), "small\n");
  commit(repo, "root");
  // The large blob goes straight into the object store, so no 69 MB file stays on disk.
  const oid = plainGit(repo, ["hash-object", "-w", "--stdin"], Buffer.from(`${"x".repeat(99)}\n`.repeat(690_000))).toString().trim();
  git(repo, "update-index", "--add", "--cacheinfo", `100644,${oid},big.txt`);
  writeFileSync(join(repo, "small.txt"), "small\nchanged\n");
  writeFileSync(join(repo, "logo.bin"), Buffer.from([0, 1, 2, 255]));
  git(repo, "add", "small.txt", "logo.bin");
  git(repo, "commit", "-q", "-m", "huge patch");
  const huge = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "small.txt"), "small\nchanged\nagain\n");
  git(repo, "add", "small.txt");
  git(repo, "commit", "-q", "-m", "after");
  const after = git(repo, "rev-parse", "HEAD");
  const map = readHistoryMap(repo);
  const site = renderMapSite(map);
  // A binary change in that commit still shows as binary, with no line counts.
  assert.deepEqual([0, 1, 2].map((i) => { const f = hunkFile(site, huge, i); return [f.path, f.diff, f.added, f.deleted, f.hunks]; }), [
    ["big.txt", "too-large", 690_000, 0, undefined], ["logo.bin", "binary", undefined, undefined, undefined], ["small.txt", "text", 1, 0, [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 2, lines: [
      { kind: "context", text: "small", oldLine: 1, newLine: 1 }, { kind: "added", text: "changed", oldLine: null, newLine: 2 },
    ] }]],
  ]);
  assert.throws(() => readCommitHunks(repo, huge, attributesOf(map)), (e: Error) => e instanceof GitOutputTooLargeError && /printed more than 64 MiB/.test(e.message));
  assert.deepEqual(readFileHunks(repo, huge, "small.txt", attributesOf(map)), hunkFile(site, huge, 2).hunks);
  assert.equal(hunkFile(site, after, 0).diff, "text");
  assert.ok(site.get(sourcePath(huge, 2))!.includes(`<span>small</span>`));
  validateHunkFiles(hunkFile(site, huge, 0), hunkFile(site, huge, 1), hunkFile(site, after, 0));
});

test("a bounded copy or rename reads just its two paths when the old file became a directory", (t) => {
  const repo = repository(), old = "source[1]", content = "shared line\n".repeat(10);
  writeFileSync(join(repo, old), content);
  commit(repo, "root");
  renameSync(join(repo, old), join(repo, "dest"));
  mkdirSync(join(repo, old));
  for (let i = 0; i < 20; i++) writeFileSync(join(repo, old, String(i)), content);
  commit(repo, "copies under the old path");
  const map = readHistoryMap(repo), c = map.commits[0]!;
  assert.ok(c.changes.some((ch) => ch.status === "copied"));
  const source = { tip: map.head, unavailable: map.attributes?.repository === "unavailable" };
  const expected = historyReader.readCommitPatch(map.repository, c, source);
  const original = childProcess.execFileSync;
  const runner = t.mock.method(childProcess, "execFileSync", (cmd: string, args: string[], options: object) => {
    if (args.includes("-p") && args.at(-1) === "--") throw Object.assign(new Error("full patch overflow"), { code: "ENOBUFS" });
    return Reflect.apply(original, childProcess, [cmd, args, options]);
  });
  syncBuiltinESMExports();
  try {
    const scoped = historyReader.readCommitPatch(map.repository, c, source, { changes: c.changes, fileLimit: 256 });
    for (const [path, patch] of expected) {
      assert.ok(patch.bytes <= 256, path);
      assert.deepEqual(scoped.get(path)?.hunks, patch.hunks, path);
      assert.equal(scoped.get(path)?.bytes, patch.bytes, path);
    }
  } finally { runner.mock.restore(); syncBuiltinESMExports(); }
});

/** A repository with three commits that change files, and one empty commit. */
function counted(files: number): string {
  const repo = repository();
  for (let i = 0; i < files; i++) writeFileSync(join(repo, `f${i}.txt`), `${i}\n`);
  commit(repo, "add");
  for (let i = 0; i < files; i++) writeFileSync(join(repo, `f${i}.txt`), `${i}\nmore\n`);
  commit(repo, "edit");
  git(repo, "commit", "-q", "--allow-empty", "-m", "empty");
  for (let i = 0; i < files; i += 2) unlinkSync(join(repo, `f${i}.txt`));
  commit(repo, "delete half");
  return repo;
}

test("hunks take one read per commit and source pages batch their object checks and reads", () => {
  // Through the seams: the hunk reader and the Git runner.
  for (const files of [2, 20]) {
    const repo = counted(files);
    const map = readHistoryMap(repo);
    const reads: string[] = [];
    const calls: string[][] = [];
    const real = gitIn(repo);
    const site = renderMapSite(map, {
      readPatch: (sha) => {
        reads.push(sha);
        const c = map.commits.find((commit) => commit.sha === sha)!;
        return historyReader.readCommitPatch(map.repository, c, { tip: map.head, unavailable: map.attributes?.repository === "unavailable" });
      },
      git: (args, options) => { calls.push(args); return real(args, options); },
    });
    assert.deepEqual(reads, map.commits.filter((c) => c.changes.length).map((c) => c.sha), "the empty commit takes no read");
    assert.deepEqual(calls, [
      ["cat-file", "--batch-check", "-Z"], ...(calls.length === 3 ? [["cat-file", "--batch-check"]] : []), ["cat-file", "--batch"],
    ]);
    assert.equal([...site.keys()].filter((p) => p.startsWith("hunks/")).length, files + files + files / 2);
  }
  // And the Git processes themselves: a logging `git` first on PATH, as in the F5 test.
  const bin = tmp();
  const log = join(bin, "calls.log");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const processes = (map: HistoryMap): string[] => {
    writeFileSync(log, "");
    withEnv({ PATH: `${bin}${delimiter}${process.env.PATH}` }, () => renderMapSite(map));
    return readFileSync(log, "utf8").split("\n").filter(Boolean);
  };
  const few = processes(readHistoryMap(counted(2))), many = processes(readHistoryMap(counted(40)));
  assert.equal(few.filter((line) => / diff-tree /.test(line)).length, 3, "one diff-tree per commit with changes");
  assert.equal(many.filter((line) => / diff-tree /.test(line)).length, 3);
  assert.equal(many.length, few.length, "the process count does not grow with the number of files");
  assert.ok(many.every((line) => / diff-tree | cat-file --batch/.test(line)), "no per-commit resolution or metadata processes");
  assert.equal(many.filter((line) => /cat-file --batch(?: |$)/.test(line)).length, 1);
});

test("parent object IDs keep ordinary and newline-bearing paths intact with both batch delimiters", () => {
  const repo = repository();
  const odd = "line\nbreak.txt";
  writeFileSync(join(repo, odd), "old\n");
  writeFileSync(join(repo, "plain.txt"), "old plain\n");
  commit(repo, "root");
  writeFileSync(join(repo, odd), "new\n");
  writeFileSync(join(repo, "plain.txt"), "new plain\n");
  const sha = commit(repo, "edit");
  const map = readHistoryMap(repo);
  assert.deepEqual(map.commits[0]!.changes.map((c) => c.path), [odd, "plain.txt"]);
  const real = gitIn(repo);
  // Exercise the NUL protocol even when the host only supports newline batch records.
  const nulGit: GitRunner = (args, options) => {
    if (!args.includes("-Z")) return real(args, options);
    const names = options!.input!.toString().split("\0").slice(0, -1);
    const ids = names.map((name) => git(repo, "rev-parse", "--verify", "--end-of-options", name));
    return Buffer.from(real(["cat-file", "--batch-check"], { input: Buffer.from(ids.join("\n") + "\n") }).toString().replaceAll("\n", "\0"));
  };
  const modern = renderMapSite(map, { git: nulGit });
  const calls: string[][] = [];
  const oldGit: GitRunner = (args, options) => {
    calls.push(args);
    if (args.includes("-Z")) throw Object.assign(new Error("git cat-file failed"), { stderr: "error: unknown switch `Z'\nusage: git cat-file <type> <object>" });
    return real(args, options);
  };
  const site = renderMapSite(map, { git: oldGit });
  assert.deepEqual(calls, [["cat-file", "--batch-check", "-Z"], ["cat-file", "--batch-check"], ["cat-file", "--batch"]]);
  for (const result of [modern, site, renderMapSite(map)]) {
    assert.ok(result.get(sourcePath(sha, 0))!.includes('<div class="ln" id="L1">'));
    assert.ok(result.get(sourcePath(sha, 0))!.includes("<span>old</span>"));
    assert.ok(result.get(sourcePath(sha, 1))!.includes("<span>old plain</span>"));
  }
});

test("pathBytes turns a path as map.json writes it back into Git's bytes", () => {
  assert.deepEqual(pathBytes("plain/ñ.txt"), Buffer.from("plain/ñ.txt"));
  assert.deepEqual(pathBytes('"caf\\350.txt"'), Buffer.from("caf\xe8.txt", "latin1"));
  assert.deepEqual(pathBytes('"\\"caf\\\\350.txt\\""'), Buffer.from('"caf\\350.txt"'));
  assert.deepEqual(pathBytes('"tab\\there\\n"'), Buffer.from("tab\there\n"));
  assert.deepEqual(pathBytes('a"'), Buffer.from('a"'));
});

test("only diff-tree patch overflow is recoverable while metadata keeps its Git error", (t) => {
  const { repo } = history();
  const map = readHistoryMap(repo, { limit: 1 });
  let fail = "cat-file";
  const original = childProcess.execFileSync;
  const mock = t.mock.method(childProcess, "execFileSync", (cmd: string, args: string[], options: object) => {
    if (cmd === "git" && args.includes(fail)) throw Object.assign(new Error("fixture output limit"), { code: "ENOBUFS" });
    return Reflect.apply(original, childProcess, [cmd, args, options]);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => readCommitHunks(repo, map.head, attributesOf(map)), (e: Error) =>
      !(e instanceof GitOutputTooLargeError) && /git cat-file printed more than 64 MiB/.test(e.message));
    for (fail of ["log", "rev-parse", "ls-tree", "config"]) {
      assert.throws(() => readHistoryMap(repo), (e: Error) =>
        !(e instanceof GitOutputTooLargeError) && e.message.includes(`git ${fail} printed more than 64 MiB`));
    }
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("Git-produced patches exactly at 1 MiB and one byte over include headers and no-newline markers", () => {
  const repo = repository();
  const sizes: [string, number][] = [["exact.txt", DIFF_LIMIT], ["limit.txt", DIFF_LIMIT + 1]];
  for (const [name, size] of sizes) {
    // Use Git's own overhead, including the full object IDs, path and EOF marker.
    writeFileSync(join(repo, name), "x"); git(repo, "add", name);
    const probe = plainGit(repo, ["diff", "--cached", "--full-index", "--no-color", "--", name]);
    assert.match(probe.toString(), /\\ No newline at end of file/);
    const content = Buffer.alloc(size - probe.length + 1, 0x78);
    content[0] = 0xff; // decoded display length differs from the original byte count
    writeFileSync(join(repo, name), content);
  }
  const sha = commit(repo, "exact patch sizes");
  const map = readHistoryMap(repo);
  const site = renderMapSite(map);
  for (const [index, [name, size]] of sizes.entries()) {
    const patch = plainGit(repo, ["diff-tree", "-r", "--root", "--no-commit-id", "-p", "--full-index", sha, "--", name]);
    assert.equal(patch.length, size);
    const file = hunkFile(site, sha, index);
    assert.deepEqual([file.path, file.added, file.diff], [name, 1, size === DIFF_LIMIT ? "text" : "too-large"]);
    if (size === DIFF_LIMIT) assert.equal(file.hunks![0]!.lines[0]!.noNewline, true);
    else assert.equal(file.hunks, undefined);
  }
});

test("a removed gitlink line opens the recorded submodule pointer without its object", () => {
  const repo = repository();
  const old = "1".repeat(40), now = "2".repeat(40);
  for (const oid of [old, now]) {
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${oid},vendor`);
    git(repo, "commit", "-q", "-m", "record pointer");
  }
  const map = readHistoryMap(repo, { limit: 1 });
  const sha = map.head, site = renderMapSite(map), file = hunkFile(site, sha, 0);
  const removed = file.hunks![0]!.lines.find((l) => l.kind === "deleted")!;
  assert.deepEqual([removed.oldLine, removed.text], [1, `Subproject commit ${old}`]);
  const source = site.get(file.source!)!;
  assert.equal(count(source, /class="ln"/g), 1);
  assert.ok(source.includes('id="L1"'));
  assert.ok(source.includes(`<span>${removed.text}</span>`));
});

test("copies and type changes get a parent page only when the diff removes lines", () => {
  const repo = repository(), lines = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
  writeFileSync(join(repo, "source"), lines);
  writeFileSync(join(repo, "empty"), ""); writeFileSync(join(repo, "type"), "target");
  commit(repo, "root");
  writeFileSync(join(repo, "source"), lines.replace("line 0", "source edit"));
  writeFileSync(join(repo, "exact"), lines);
  writeFileSync(join(repo, "longer"), lines + "added\n");
  writeFileSync(join(repo, "edited"), lines.replace("line 19", "copy edit"));
  for (const path of ["type", "empty"]) { unlinkSync(join(repo, path)); symlinkSync("target", join(repo, path)); }
  const sha = commit(repo, "copies and type changes");
  const map = readHistoryMap(repo, { limit: 1 }), site = renderMapSite(map);
  const cases: Record<string, [string, boolean]> = {
    exact: ["copied", false], longer: ["copied", false], edited: ["copied", true],
    empty: ["type-changed", false], type: ["type-changed", true], source: ["modified", true],
  };
  assert.equal(map.commits[0]!.changes.length, Object.keys(cases).length);
  map.commits[0]!.changes.forEach((ch, index) => {
    const f = hunkFile(site, sha, index), [status, source] = cases[ch.path]!;
    assert.equal(ch.status, status);
    assert.equal(!!f.source, source, ch.path);
    assert.equal(site.has(sourcePath(sha, index)), source, ch.path);
    if (source) assert.ok(site.get(f.source!)!.includes('id="L1"'));
  });
});

test("the HTML shell accepts navigation and extra styles while preserving report defaults", () => {
  const options = { path: "index.html", title: "title", section: null, body: "body", source: "fixture" };
  const nav = '<nav aria-label="Custom">Navigation</nav>', css = ".example{display:block}";
  const html = page({ ...options, navigation: nav, extraStyles: css });
  assert.ok(html.includes(nav));
  assert.ok(html.includes(css + "</style>"));
  assert.equal(html.includes('aria-label="Report"'), false);
  assert.equal(page(options), page({ ...options, extraStyles: "" }));
  assert.ok(page(options).includes('<nav class="primary" aria-label="Report">'));
});

test("an overflowing commit with 1000 small files uses at most ten diff-tree processes and matches its fitting twin", (t) => {
  const repo = repository();
  for (let i = 0; i < 999; i++) writeFileSync(join(repo, `small-${i}`), `small ${i}\n`);
  writeFileSync(Buffer.concat([Buffer.from(join(repo, "small-")), Buffer.from([0xff])]), "small 999\n");
  const bigName = Buffer.from([0x62, 0x69, 0x67, 0xfe]);
  writeFileSync(Buffer.concat([Buffer.from(repo + "/"), bigName]), Buffer.alloc(2 << 20, "x"));
  const twin = commit(repo, "same changes"), expected = renderMapSite(readHistoryMap(repo));
  const blob = plainGit(repo, ["hash-object", "-w", "--stdin"], Buffer.alloc(65 << 20, "x")).toString().trim();
  plainGit(repo, ["update-index", "-z", "--index-info"], Buffer.concat([Buffer.from(`100644 ${blob}\t`), bigName, Buffer.from([0])]));
  git(repo, "commit", "--amend", "--no-edit", "-q");
  const map = readHistoryMap(repo), trace = join(tmp(), "git-events");
  const overflows: string[] = [];
  const original = childProcess.execFileSync;
  const runner = t.mock.method(childProcess, "execFileSync", (cmd: string, args: string[], options: object) => {
    try { return Reflect.apply(original, childProcess, [cmd, args, options]); } catch (e) {
      if ((args.includes("diff-tree") || args.includes("tails-file-patch")) && (e as NodeJS.ErrnoException).code === "ENOBUFS") {
        overflows.push(args.at(-1) === "--" ? "whole commit" : "file paths");
      }
      throw e;
    }
  });
  syncBuiltinESMExports();
  let actual;
  try { actual = withEnv({ GIT_TRACE2_EVENT: trace }, () => renderMapSite(map)); } finally { runner.mock.restore(); syncBuiltinESMExports(); }
  const events = readFileSync(trace, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  const calls: string[][] = events.filter((e) => e.event === "start").map((e) => e.argv)
    .filter((args) => args.includes("diff-tree") || args.includes("tails-file-patch"));
  assert.deepEqual(overflows, ["whole commit", "file paths"]);
  assert.ok(calls.length <= 10, `${calls.length} diff-tree processes for 1001 files`);
  assert.ok(calls.filter((args) => args.includes("tails-file-patch")).length >= 2, "both the singleton and batch use the Git alias");
  const changes = map.commits[0]!.changes;
  assert.equal(changes.length, 1001);
  changes.forEach((_, i) => {
    // The commit ID is the only revision-dependent field in these root hunk files.
    const file = actual.get(hunkPath(map.head, i))!;
    assert.equal(file.replace(map.head, twin), expected.get(hunkPath(twin, i)));
  });
  t.diagnostic(`${calls.length} diff-tree processes for ${changes.length} byte-compared hunk files`);
});

test("four 20 MiB short-line files and 1000 small files fit a 512 MiB heap with bounded Git reads", (t) => {
  const repo = repository();
  for (let i = 0; i < 1000; i++) writeFileSync(join(repo, `small-${i}`), `small ${i}\n`);
  const rows = Buffer.alloc(20 << 20, "x\n");
  for (let i = 0; i < 4; i++) writeFileSync(join(repo, `large-${i}`), rows);
  commit(repo, "short lines");
  const probe = fileURLToPath(new URL("./map-overflow-probe.js", import.meta.url));
  const run = spawnSync(process.execPath, ["--max-old-space-size=512", probe, repo], { encoding: "utf8", cwd: repo });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  t.diagnostic(run.stdout.trim());
  const [whole, ...files]: { paths: string[]; maxBuffer: number }[] = result.overflows;
  assert.deepEqual(whole, { paths: [], maxBuffer: 64 << 20 });
  assert.equal(files.length, 4);
  for (const { paths, maxBuffer } of files) {
    assert.equal(paths.length, 1);
    assert.ok(maxBuffer >= DIFF_LIMIT && maxBuffer < DIFF_LIMIT + 1024, String(maxBuffer));
  }
  assert.equal(result.nodeStarts, 0);
  assert.deepEqual(result.labels, { "too-large": 4, text: 1000 });
  // All hunk file paths and bytes from 86ec78a, with only the commit ID and size label normalized.
  assert.equal(result.digest, "f5c556c7aac38f96cb6e7dc4f65a32b19c2102f5ed10db8a8bbbe4428a1e7579");
});

test("the display limit skips hunk objects for oversized sections in a fitting commit", () => {
  const repo = repository();
  writeFileSync(join(repo, "big"), "x\n".repeat(10_000));
  writeFileSync(join(repo, "small"), "tail\n");
  commit(repo, "two sections");
  const map = readHistoryMap(repo), c = map.commits[0]!;
  const patches = historyReader.readCommitPatch(repo, c, attributesOf(map), { changes: c.changes, fileLimit: 1024 });
  assert.ok(patches.get("big")!.bytes > 1024);
  assert.equal(!!patches.get("big")!.hunks, false);
  assert.deepEqual(patches.get("small")!.hunks, readFileHunks(repo, c.sha, "small", attributesOf(map)));
});

test("a small edit in two blobs totaling over 1 MiB gets a single bounded read", (t) => {
  const repo = repository(), common = "row\n".repeat(150_000);
  writeFileSync(join(repo, "data"), common + "old\n");
  commit(repo, "old");
  writeFileSync(join(repo, "data"), common + "new\n");
  writeFileSync(join(repo, "other"), "small\n");
  commit(repo, "small edits");
  const map = readHistoryMap(repo), c = map.commits[0]!, source = attributesOf(map);
  const expected = readFileHunks(repo, c.sha, "data", source);
  const original = childProcess.execFileSync, limits: number[] = [];
  const spy = t.mock.method(childProcess, "execFileSync", (cmd: string, args: string[], options: { maxBuffer: number }) => {
    if (args.includes("-p") && args.at(-1) === "--") throw Object.assign(new Error("full patch"), { code: "ENOBUFS" });
    if (args.includes("--diff-filter=M")) limits.push(options.maxBuffer);
    return Reflect.apply(original, childProcess, [cmd, args, options]);
  });
  syncBuiltinESMExports();
  try {
    const patches = historyReader.readCommitPatch(repo, c, source, { changes: c.changes, fileLimit: DIFF_LIMIT });
    assert.deepEqual(patches.get("data")!.hunks, expected);
    assert.equal(limits.length, 1);
    assert.ok(limits[0]! >= DIFF_LIMIT && limits[0]! < DIFF_LIMIT + 1024, String(limits));
  } finally { spy.mock.restore(); syncBuiltinESMExports(); }
});

test("overflow recovery packs patches by estimated bytes before a batch can overflow", (t) => {
  const repo = repository();
  for (let i = 0; i < 90; i++) writeFileSync(join(repo, "f" + i), "tiny\n");
  commit(repo, "one blob shared by ninety files");
  const map = readHistoryMap(repo), c = map.commits[0]!, source = attributesOf(map);
  const expected = historyReader.readCommitPatch(repo, c, source);
  const original = childProcess.execFileSync, batches: number[] = [];
  const size = 800 << 10;
  const mock = t.mock.method(childProcess, "execFileSync", (cmd: string, args: string[], options: object) => {
    if (args.includes("-p")) {
      const count = args.length - args.indexOf("--") - 1;
      if (!count) throw Object.assign(new Error("full patch"), { code: "ENOBUFS" });
      batches.push(count);
    }
    const output = Reflect.apply(original, childProcess, [cmd, args, options]) as Buffer;
    return args.includes("--batch-check=%(objectname) %(objectsize)")
      ? Buffer.from(output.toString().replace(/ \d+\n/g, ` ${size}\n`)) : output;
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(historyReader.readCommitPatch(repo, c, source, { changes: c.changes, fileLimit: DIFF_LIMIT }), expected);
    assert.ok(batches.length > 1 && batches.every((n) => 2 * n * size < (64 << 20)), String(batches));
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("a single mapped commit offers its preceding layout only when its first parent is known", () => {
  const { repo, root } = history();
  const map = readHistoryMap(repo, { ref: root, limit: 1 });
  const html = renderMapSite(map).get("index.html")!;
  assert.match(html, /id="point-0" type="range" min="-1" max="0" value="-1"/);
  assert.doesNotMatch(html, /data-compare[^>]* disabled/);
  const shallow = join(tmp(), "clone");
  git(repo, "clone", "-q", "--depth", "1", pathToFileURL(repo).href, shallow);
  const boundary = readHistoryMap(shallow);
  assert.equal(boundary.commits[0]!.firstParentMissing, true);
  const unavailable = renderMapSite(boundary).get("index.html")!;
  assert.match(unavailable, /id="point-0" type="range" min="0" max="0"/);
  assert.match(unavailable, /data-compare[^>]* disabled/);
});

test("overflow recovery splits batches of exact paths and verifies every plain record's blobs", (t) => {
  const repo = repository(), paths = ["[old]", "m?", "type", "literal*"];
  for (const path of paths) writeFileSync(join(repo, path), path + "\n");
  commit(repo, "root");
  unlinkSync(join(repo, "[old]"));
  writeFileSync(join(repo, "m?"), "new\n");
  unlinkSync(join(repo, "type")); symlinkSync("literal*", join(repo, "type"));
  writeFileSync(join(repo, "[new]"), "added\n");
  commit(repo, "add, modify, delete and type change");
  const map = readHistoryMap(repo), change = map.commits[0]!, source = attributesOf(map);
  const expected = historyReader.readCommitPatch(repo, change, source);
  assert.deepEqual(new Set(change.changes.map((c) => c.status)), new Set(["added", "modified", "deleted", "type-changed"]));
  const blob = git(repo, "rev-parse", "HEAD:m?");
  const original = childProcess.execFileSync, sizes: number[] = [];
  let corrupt = false;
  const runner = t.mock.method(childProcess, "execFileSync", (cmd: string, args: string[], options: object) => {
    const patch = args.includes("diff-tree") && args.includes("-p");
    const count = args.length - args.indexOf("--") - 1;
    if (patch && count) sizes.push(count);
    if (patch && (count === 0 || count > 2)) throw Object.assign(new Error("batch full"), { code: "ENOBUFS" });
    const output = Reflect.apply(original, childProcess, [cmd, args, options]) as Buffer;
    if (corrupt && patch) return Buffer.from(output.toString("latin1").replaceAll(blob, "1".repeat(blob.length)), "latin1");
    return output;
  });
  syncBuiltinESMExports();
  try {
    const recover = () => historyReader.readCommitPatch(repo, change, source, { changes: change.changes, fileLimit: DIFF_LIMIT });
    assert.deepEqual(recover(), expected);
    assert.deepEqual(sizes, [4, 2, 2]);
    corrupt = true;
    assert.throws(recover, /file patch does not match the recorded change for m\?/);
  } finally { runner.mock.restore(); syncBuiltinESMExports(); }
});
