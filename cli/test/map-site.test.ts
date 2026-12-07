// The tails map site: escaping, the hunk file layout, both size caps and how many Git processes it starts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";
import { GitOutputTooLargeError, readCommitHunks, readHistoryMap, type HistoryMap } from "../src/history-map.js";
import { DIFF_LIMIT, gitIn, hasSource, hunkPath, pathBytes, renderMapSite, SOURCE_LIMIT, sourcePath, type GitRunner, type HunkFile } from "../src/map-site.js";
import { esc } from "../src/html.js";
import { git, tmp } from "./helpers.js";
import { commit, history, plainGit, repository, withEnv } from "./map-helpers.js";

const hunkFile = (site: Map<string, string>, sha: string, index: number): HunkFile => JSON.parse(site.get(hunkPath(sha, index))!) as HunkFile;
const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;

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
    const hunks = readCommitHunks(repo, c.sha);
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
});

test("a commit patch above the reader's 64 MiB buffer shows its files as too large, and the rest of the map still renders", () => {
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
  assert.throws(() => readCommitHunks(repo, huge), (e: Error) => e instanceof GitOutputTooLargeError && /printed more than 64 MiB/.test(e.message));
  const site = renderMapSite(map);
  // A binary change in that commit still shows as binary, with no line counts.
  assert.deepEqual([0, 1, 2].map((i) => { const f = hunkFile(site, huge, i); return [f.path, f.diff, f.added, f.deleted, f.hunks]; }), [
    ["big.txt", "commit-too-large", 690_000, 0, undefined], ["logo.bin", "binary", undefined, undefined, undefined], ["small.txt", "commit-too-large", 1, 0, undefined],
  ]);
  assert.equal(hunkFile(site, after, 0).diff, "text");
  assert.ok(site.get(sourcePath(huge, 2))!.includes(`<span>small</span>`));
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

test("hunks take one read per commit, never one per file; source pages take two Git processes in all", () => {
  // Through the seams: the hunk reader and the Git runner.
  for (const files of [2, 20]) {
    const repo = counted(files);
    const map = readHistoryMap(repo);
    const reads: string[] = [];
    const calls: string[][] = [];
    const real = gitIn(repo);
    const site = renderMapSite(map, {
      readHunks: (sha) => { reads.push(sha); return readCommitHunks(repo, sha); },
      git: (args, options) => { calls.push(args); return real(args, options); },
    });
    assert.deepEqual(reads, map.commits.filter((c) => c.changes.length).map((c) => c.sha), "the empty commit takes no read");
    assert.deepEqual(calls, [["cat-file", "--batch-check", "-Z"], ["cat-file", "--batch"]]);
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
  assert.equal(many.filter((line) => /cat-file --batch/.test(line)).length, 2);
});

test("a path with a line break gets its source page through -Z; a Git without -Z says it cannot look it up", () => {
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
  assert.ok(renderMapSite(map).get(sourcePath(sha, 0))!.includes("<span>old</span>"));
  const real = gitIn(repo);
  const calls: string[][] = [];
  const oldGit: GitRunner = (args, options) => {
    calls.push(args);
    if (args.includes("-Z")) throw Object.assign(new Error("git cat-file failed"), { stderr: "error: unknown switch `Z'\nusage: git cat-file <type> <object>" });
    return real(args, options);
  };
  const site = renderMapSite(map, { git: oldGit });
  assert.deepEqual(calls, [["cat-file", "--batch-check", "-Z"], ["cat-file", "--batch-check"], ["cat-file", "--batch"]]);
  assert.match(site.get(sourcePath(sha, 0))!, /This path holds a line break, and this Git cannot look it up/);
  assert.ok(site.get(sourcePath(sha, 1))!.includes("<span>old plain</span>"));
});

test("pathBytes turns a path as map.json writes it back into Git's bytes", () => {
  assert.deepEqual(pathBytes("plain/ñ.txt"), Buffer.from("plain/ñ.txt"));
  assert.deepEqual(pathBytes('"caf\\350.txt"'), Buffer.from("caf\xe8.txt", "latin1"));
  assert.deepEqual(pathBytes('"\\"caf\\\\350.txt\\""'), Buffer.from('"caf\\350.txt"'));
  assert.deepEqual(pathBytes('"tab\\there\\n"'), Buffer.from("tab\there\n"));
  assert.deepEqual(pathBytes('a"'), Buffer.from('a"'));
});
