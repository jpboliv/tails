// tails map against Git's edge cases: copies, user configuration, process count, path bytes, partial clones.
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { delimiter, join } from "node:path";
import { createHash } from "node:crypto";
import { renderMapSite } from "../src/map-site.js";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { readCommitHunks, readFileHunks, readHistoryMap, readCommitPatch, type HistoryMap } from "../src/history-map.js";
import { cli, git, read, tmp } from "./helpers.js";
import { assertMatchesGit, attributesOf, commit, history, plainGit, repository, withEnv } from "./map-helpers.js";

const tenLines = (word: string) => Array.from({ length: 10 }, (_, i) => `${word} ${i + 1}`);

test("F2: a copy's hunks hold only the copy's lines when its source changed in the same commit", () => {
  const repo = repository();
  const lines = tenLines("line");
  writeFileSync(join(repo, "src.txt"), lines.join("\n") + "\n");
  commit(repo, "root");
  writeFileSync(join(repo, "src.txt"), ["SOURCE EDIT", ...lines.slice(1)].join("\n") + "\n");
  writeFileSync(join(repo, "dst.txt"), [...lines.slice(0, 9), "COPY EDIT"].join("\n") + "\n");
  const sha = commit(repo, "copy with an edit, source edited too");
  const map = readHistoryMap(repo);
  assert.deepEqual(map.commits[0]!.changes, [
    { id: `${sha}:dst.txt`, status: "copied", path: "dst.txt", oldPath: "src.txt", binary: false, added: 1, deleted: 1 },
    { id: `${sha}:src.txt`, status: "modified", path: "src.txt", binary: false, added: 1, deleted: 1 },
  ]);
  const context = (n: number) => ({ kind: "context", text: `line ${n}`, oldLine: n, newLine: n });
  assert.deepEqual(readFileHunks(repo, sha, "dst.txt", attributesOf(map)), [{
    oldStart: 7, oldCount: 4, newStart: 7, newCount: 4,
    lines: [context(7), context(8), context(9), { kind: "deleted", text: "line 10", oldLine: 10, newLine: null }, { kind: "added", text: "COPY EDIT", oldLine: null, newLine: 10 }],
  }]);
  assert.equal(readFileHunks(repo, sha, "src.txt", attributesOf(map))[0]!.lines[1]!.text, "SOURCE EDIT");
  assertMatchesGit(repo, map); // F10
});

/** Git settings that change raw Git output, set through GIT_CONFIG_COUNT and its pairs. */
function hostileConfig(orderFile: string): Record<string, string> {
  const settings = [
    ["log.showSignature", "true"], ["diff.suppressBlankEmpty", "true"], ["diff.algorithm", "histogram"], ["diff.noprefix", "true"],
    ["color.ui", "always"], ["color.diff", "always"], ["diff.mnemonicPrefix", "true"], ["core.quotePath", "false"],
    ["diff.renameLimit", "1"], ["diff.indentHeuristic", "false"], ["diff.orderFile", orderFile], ["i18n.logOutputEncoding", "ISO-8859-1"],
    ["diff.interHunkContext", "10"], ["diff.context", "0"], ["diff.renames", "false"], ["diff.relative", "true"],
  ];
  return {
    GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(settings.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key!], [`GIT_CONFIG_VALUE_${i}`, value!]])),
  };
}

test("F4: a hostile Git configuration changes neither map.json nor the hunks", (t) => {
  const repo = repository();
  // Blank context lines, content whose line counts differ between Myers and histogram, an insertion the
  // indent heuristic places, two files an order file reverses, two edited renames (more than a rename
  // limit of 1 allows), and a non-ASCII author and subject.
  const letters = (word: string) => [...word].join("\n") + "\n";
  writeFileSync(join(repo, "blank.txt"), "a\n\nb\n\nc\n\nd\n");
  writeFileSync(join(repo, "alg.txt"), letters("aeaiiiiaiiaaeeaaeaeieeiaaa"));
  writeFileSync(join(repo, "indent.txt"), "{\nf() {\n\n  return;\n{\n  y();\n  return;\n}\nf() {\ng() {\n");
  writeFileSync(join(repo, "a.txt"), "first\n");
  writeFileSync(join(repo, "z.txt"), "last\n");
  writeFileSync(join(repo, "one.txt"), tenLines("one").join("\n") + "\n");
  writeFileSync(join(repo, "two.txt"), tenLines("two").join("\n") + "\n");
  commit(repo, "root");
  writeFileSync(join(repo, "blank.txt"), "a\n\nB\n\nc\n\nd\n");
  writeFileSync(join(repo, "alg.txt"), letters("aeeiaieiiieeiaaeaiaiiaaeeeaa"));
  writeFileSync(join(repo, "indent.txt"), "{\nf() {\n\n  return;\n{\nf() {\n}\n  y();\n{\n  y();\n  return;\n}\nf() {\ng() {\n");
  writeFileSync(join(repo, "a.txt"), "FIRST\n");
  writeFileSync(join(repo, "z.txt"), "LAST\n");
  git(repo, "mv", "one.txt", "uno.txt");
  git(repo, "mv", "two.txt", "dos.txt");
  writeFileSync(join(repo, "uno.txt"), [...tenLines("one"), "eleven"].join("\n") + "\n");
  writeFileSync(join(repo, "dos.txt"), [...tenLines("two"), "eleven"].join("\n") + "\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--author", "Zoë <zoe@example.invalid>", "-m", "café");
  // A signed commit, with a throwaway SSH key, makes log.showSignature print text into git log output.
  writeFileSync(join(repo, "signed.txt"), "signed\n");
  git(repo, "add", "-A");
  const key = join(tmp(), "key");
  let keygen = true;
  try {
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "tails-test", "-f", key], { stdio: "ignore" });
  } catch (e) {
    if ((e as { code?: string }).code !== "ENOENT") throw e;
    keygen = false;
  }
  if (keygen) {
    git(repo, "-c", "gpg.format=ssh", "-c", `user.signingKey=${key}`, "commit", "-q", "-S", "-m", "signed");
    assert.match(git(repo, "cat-file", "commit", "HEAD"), /^gpgsig -----BEGIN SSH SIGNATURE-----$/m);
  } else {
    t.diagnostic("ssh-keygen is not installed, so the fixture has no signed commit and log.showSignature goes untested");
    git(repo, "commit", "-q", "-m", "unsigned: ssh-keygen is not installed");
  }

  const orderFile = join(tmp(), "order");
  writeFileSync(orderFile, "z.txt\n");
  const empty = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined, GIT_DIFF_OPTS: undefined };
  const hostile = { ...empty, ...hostileConfig(orderFile), GIT_DIFF_OPTS: "--unified=0" };
  const run = (vars: Record<string, string | undefined>) => withEnv(vars, () => {
    const out = tmp();
    const result = cli("map", "--repo", repo, "--out", out, "--no-serve");
    assert.equal(result.code, 0, result.stderr);
    const map = read(join(out, "map.json"));
    const parsed: HistoryMap = JSON.parse(map);
    const { commits } = parsed;
    return {
      map,
      commitHunks: JSON.stringify(commits.map((c) => [...readCommitHunks(repo, c.sha, attributesOf(parsed))])),
      fileHunks: JSON.stringify(commits.map((c) => c.changes.map((ch) => readFileHunks(repo, c.sha, ch.path, attributesOf(parsed))))),
      // Without Tails' pins, the same configuration changes what Git prints.
      raw: execFileSync("git", ["-C", repo, "log", "-p", "--raw", "--numstat", "-M", "-C", "--format=%an %s"], { stdio: "pipe" }).toString("latin1"),
    };
  });
  const before = run(empty);
  const after = run(hostile);
  assert.notEqual(after.raw, before.raw);
  assert.equal(after.map, before.map);
  assert.equal(after.commitHunks, before.commitHunks);
  assert.equal(after.fileHunks, before.fileHunks);
  const map = JSON.parse(before.map) as HistoryMap;
  assert.equal(map.commits[1]!.author, "Zoë");
  assert.ok(map.commits[1]!.changes.some((c) => c.status === "renamed" && c.path === "uno.txt"));
  assertMatchesGit(repo, map); // F10
});

test("F5: a resolved commit takes one diff-tree and two selections reuse its patches", (t) => {
  const repo = repository();
  writeFileSync(join(repo, "one.txt"), "1\n");
  commit(repo, "one file");
  for (let i = 0; i < 20; i++) writeFileSync(join(repo, `f${i}.txt`), `${i}\n`);
  commit(repo, "twenty files");
  const map = readHistoryMap(repo);
  const source = { tip: map.head, unavailable: map.attributes?.repository === "unavailable" };
  const calls: string[][] = [];
  const original = childProcess.execFileSync;
  const runner = t.mock.method(childProcess, "execFileSync", (cmd: string, args: string[], options: object) => {
    assert.equal(cmd, "git");
    calls.push(args);
    return Reflect.apply(original, childProcess, [cmd, args, options]);
  });
  syncBuiltinESMExports();
  try {
    for (const c of map.commits) {
      // The map already knows whether Git needs the empty-worktree attribute fallback.
      for (const unavailable of new Set([source.unavailable, true])) {
        calls.length = 0;
        const patches = readCommitPatch(map.repository, c, { ...source, unavailable });
        assert.equal(patches.size, c.changes.length);
        for (const ch of c.changes.slice(0, 2)) {
          const expected = ch.path === "one.txt" ? "1" : ch.path.slice(1, -4);
          assert.equal(patches.get(ch.path)?.hunks?.[0]?.lines[0]?.text, expected);
        }
        assert.equal(calls.length, 1);
        const argv = calls[0]!;
        assert.ok(argv.includes("diff-tree"));
        assert.deepEqual(argv.slice(-c.parents.length - 2), [...c.parents, c.sha, "--"]);
      }
    }
    calls.length = 0;
    assert.equal(readFileHunks(repo, "HEAD", "f7.txt", source)[0]?.lines[0]?.text, "7");
    assert.deepEqual(calls.filter((args) => args.includes("-p")).map((args) => args.slice(args.indexOf("--") + 1)), [[String.raw`:(top,glob)\f7.txt`]]);
  } finally { runner.mock.restore(); syncBuiltinESMExports(); }
  assertMatchesGit(repo, map);
});

test("F6: paths that are not valid UTF-8 keep distinct, lossless names in IDs, files and hunks", () => {
  const repo = repository();
  writeFileSync(join(repo, "readme.txt"), "x\n");
  commit(repo, "root");
  // Latin-1 names go straight into the index: some file systems (APFS) refuse them.
  const blob = (content: string) => plainGit(repo, ["hash-object", "-w", "--stdin"], Buffer.from(content)).toString().trim();
  const index = (entries: [string, string][]) => plainGit(repo, ["update-index", "-z", "--index-info"], Buffer.concat(entries.flatMap(([path, line]) => [Buffer.from(`${line}\t`), Buffer.from(path, "latin1"), Buffer.from([0])])));
  const grave = blob("e grave\n"), acute = blob("e acute\n");
  index([["caf\xe8.txt", `100644 blob ${grave}`], ["caf\xe9.txt", `100644 blob ${acute}`], ['"caf\\350.txt"', `100644 blob ${blob("looks quoted\n")}`]]);
  git(repo, "commit", "-q", "-m", "latin-1 names"); // not commit(): its `add -A` would drop the index-only names
  const added = git(repo, "rev-parse", "HEAD");
  index([["caf\xe8.txt", `0 ${"0".repeat(grave.length)}`], ["caf\xe8 moved.txt", `100644 blob ${grave}`]]);
  git(repo, "commit", "-q", "-m", "rename a latin-1 name");
  const map = readHistoryMap(repo);
  // Git's own quoting: the two Latin-1 names, and a UTF-8 name that starts with a double quote.
  assert.deepEqual(map.commits[1]!.changes.map((c) => c.path), ['"\\"caf\\\\350.txt\\""', '"caf\\350.txt"', '"caf\\351.txt"']);
  assert.equal(new Set(map.commits[1]!.changes.map((c) => c.id)).size, 3);
  assert.deepEqual(map.commits[0]!.changes, [{ id: `${map.commits[0]!.sha}:"caf\\350 moved.txt"`, status: "renamed", path: '"caf\\350 moved.txt"', oldPath: '"caf\\350.txt"', binary: false, added: 0, deleted: 0 }]);
  assert.deepEqual(map.files.map((f) => [f.path, f.status]), [
    ['"\\"caf\\\\350.txt\\""', "present"], ['"caf\\350 moved.txt"', "present"], ['"caf\\350.txt"', "deleted"], ['"caf\\351.txt"', "present"], ["readme.txt", "present"],
  ]);
  assert.equal(readFileHunks(repo, added, '"caf\\350.txt"', { tip: added })[0]!.lines[0]!.text, "e grave");
  assert.equal(readFileHunks(repo, added, '"caf\\351.txt"', { tip: added })[0]!.lines[0]!.text, "e acute");
  assertMatchesGit(repo, map); // F10: the same names as Git's core.quotePath output
});

test("F7: a partial clone that lacks objects names the clone and the missing object", () => {
  const { repo } = history();
  git(repo, "config", "uploadpack.allowFilter", "true");
  const clone = join(tmp(), "partial");
  git(repo, "clone", "-q", "--no-local", "--filter=blob:none", pathToFileURL(repo).href, clone);
  const missing = () => git(clone, "rev-list", "--objects", "--missing=print", "--all").split("\n").filter((line) => line.startsWith("?"));
  const absent = missing();
  assert.ok(absent.length > 0);
  const bin = tmp(), calls = join(bin, "calls");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  const result = withEnv({ PATH: `${bin}${delimiter}${process.env.PATH}` }, () => cli("map", "--repo", clone, "--out", tmp()));
  assert.match(read(calls).split("\n").find((args) => args.includes(" config --get-regexp ")) ?? "", /--literal-pathspecs/);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /^tails: .*\/partial: this is a partial clone of promisor remote "origin", and object [0-9a-f]{40,64} is not local\. tails map never fetches objects: fetch them first, or map a full clone\.$/);
  assert.deepEqual(missing(), absent);
});

test("the mapped tip governs two checkouts despite dirty, personal and system attributes and drivers", () => {
  const repo = repository();
  writeFileSync(join(repo, ".gitattributes"), "past.txt -diff\n");
  for (const name of ["past.txt", "tracked.txt", "driver.txt"]) writeFileSync(join(repo, name), "before\n");
  writeFileSync(join(repo, "driver.txt"), [..."aeaiiiiaiiaaeeaaeaeieeiaaa"].join("\n") + "\n");
  const root = commit(repo, "root rules");
  writeFileSync(join(repo, ".gitattributes"), "tracked.txt -diff\nPAST.TXT -diff\ndriver.txt diff=maptest\n");
  for (const name of ["past.txt", "tracked.txt", "driver.txt"]) writeFileSync(join(repo, name), "after\n");
  writeFileSync(join(repo, "driver.txt"), [..."aeeiaieiiieeiaaeaiaiiaaeeeaa"].join("\n") + "\n");
  const tip = commit(repo, "mapped rules");
  const dir = tmp(), checkout = join(dir, "checkout");
  function capture() {
    const out = tmp(), r = cli("map", "--repo", checkout, "--ref", tip, "--out", out, "--no-serve");
    assert.equal(r.code, 0, r.stderr);
    const json = read(join(out, "map.json")), parsed: HistoryMap = JSON.parse(json);
    const hunks = parsed.commits.map((c) => c.changes.map((ch, i) => {
      const site = read(join(out, "site", "hunks", c.sha, i + ".json"));
      const api = readFileHunks(checkout, c.sha, ch.path, attributesOf(parsed));
      assert.deepEqual(api, JSON.parse(site).hunks ?? [], ch.path);
      return { site, api };
    }));
    return { json, parsed, hunks };
  }
  git(repo, "clone", "-q", "--local", repo, checkout);
  const reference = capture();
  // Mount the second independent checkout at the very same canonical path so the bytes are comparable.
  renameSync(checkout, join(dir, "first"));
  git(repo, "clone", "-q", "--local", repo, checkout);
  git(checkout, "checkout", "-q", root);
  writeFileSync(join(checkout, ".gitattributes"), "* -diff\n"); git(checkout, "add", ".gitattributes");
  writeFileSync(join(checkout, ".gitattributes"), "past.txt -diff\ntracked.txt diff\n");
  const attrs = join(dir, "personal-attrs"), config = join(dir, "personal-config");
  writeFileSync(attrs, "*.txt -diff\n");
  writeFileSync(config, `[core]\n attributesFile = ${attrs}\n bigFileThreshold = 1\n[diff "maptest"]\n binary = true\n algorithm = histogram\n`);
  git(checkout, "config", "core.ignoreCase", "true");
  git(checkout, "config", "core.bigFileThreshold", "1");
  git(checkout, "config", "diff.maptest.algorithm", "histogram");
  const changed = withEnv({ GIT_CONFIG_GLOBAL: config, GIT_CONFIG_SYSTEM: config, GIT_CONFIG_NOSYSTEM: "0", GIT_ATTR_SOURCE: root }, capture);
  assert.equal(changed.json, reference.json);
  assert.deepEqual(changed.hunks, reference.hunks);
  for (const c of changed.parsed.commits) {
    const binary = c.changes.filter((ch) => ch.binary).map((ch) => ch.path);
    assert.deepEqual(binary, changed.parsed.attributes?.repository === "unavailable" ? [] : ["tracked.txt"]);
  }
  // Git always consults info/attributes, including when its override disagrees with the committed rules.
  const info = "past.txt -diff\n";
  writeFileSync(join(checkout, ".git", "info", "attributes"), info);
  const override = capture().parsed;
  assert.equal(override.attributes?.infoAttributesSha256, createHash("sha256").update(info).digest("hex"));
  assert.ok(override.commits.every((c) => c.changes.find((ch) => ch.path === "past.txt")!.binary));
  git(checkout, "config", "diff.maptest.binary", "true");
  const local = capture().parsed;
  const records = plainGit(checkout, ["config", "--includes", "-z", "--get-regexp", "^diff\\..+\\.(binary|funcname|xfuncname)$"]);
  assert.equal(local.attributes?.localDiffDriversSha256, createHash("sha256").update(records).digest("hex"));
  if (!local.attributes?.repository) assert.ok(local.commits.every((c) => c.changes.find((ch) => ch.path === "driver.txt")!.binary));
});

test("Git without --attr-source ignores worktree and index attributes and records the fallback", () => {
  const repo = repository();
  writeFileSync(join(repo, ".gitattributes"), "*.txt -diff\n");
  writeFileSync(join(repo, "file.txt"), "hello\n");
  const sha = commit(repo, "root");
  const bin = tmp();
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\nfor a do case "$a" in --attr-source=*) echo 'unknown option: --attr-source' >&2; exit 129;; esac; done\nexec "${real}" "$@"\n`, { mode: 0o755 });
  withEnv({ PATH: `${bin}${delimiter}${process.env.PATH}` }, () => {
    const map = readHistoryMap(repo);
    assert.equal(map.attributes?.repository, "unavailable");
    assert.equal(map.commits[0]!.changes.find((ch) => ch.path === "file.txt")!.binary, false);
    assert.equal(readFileHunks(repo, sha, "file.txt", attributesOf(map))[0]!.lines[0]!.text, "hello");
    const site = renderMapSite(map);
    assert.equal(JSON.parse(site.get(`hunks/${sha}/1.json`)!).diff, "text");
  });
});

test("a binary-to-symlink type change has no hunks from either reader", () => {
  const repo = repository();
  writeFileSync(join(repo, "asset"), Buffer.from([0, 1, 2, 255])); commit(repo, "binary");
  unlinkSync(join(repo, "asset")); symlinkSync("destination", join(repo, "asset"));
  const sha = commit(repo, "replace by a symlink");
  const change = readHistoryMap(repo).commits[0]!.changes[0]!;
  assert.deepEqual([change.status, change.binary], ["type-changed", true]);
  assert.deepEqual(readCommitHunks(repo, sha, { tip: sha }).get("asset"), []);
  assert.deepEqual(readFileHunks(repo, sha, "asset", { tip: sha }), []);
});

test("pinned Git honors only an ownership exception granted by the user's configuration", (t) => {
  const { repo } = history(), config = join(tmp(), "personal.gitconfig");
  writeFileSync(config, `[safe]\n directory = ${repo}\n`);
  const original = childProcess.execFileSync, calls: string[][] = [];
  const runner = t.mock.method(childProcess, "execFileSync", (cmd: string, args: string[], options: object) => {
    if (cmd === "git") calls.push(args);
    return Reflect.apply(original, childProcess, [cmd, args, options]);
  });
  const capture = () => cli("map", "--repo", repo, "--out", tmp(), "--no-serve");
  const allowed = `safe.directory=${repo}`;
  syncBuiltinESMExports();
  try {
    withEnv({ GIT_CONFIG_GLOBAL: config, GIT_TEST_ASSUME_DIFFERENT_OWNER: undefined }, () => {
      assert.equal(capture().code, 0);
      assert.ok(!calls.some((args) => args.includes(allowed)));
    });
    calls.length = 0;
    withEnv({ GIT_CONFIG_GLOBAL: config, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" }, () => {
      const result = capture();
      assert.equal(result.code, 0, result.stderr);
      for (const command of ["log", "ls-tree", "diff-tree"]) assert.ok(calls.some((args) => args.includes(command) && args.includes(allowed)), command);
      assert.equal(calls.filter((args) => args.includes("--show-cdup")).length, 1);
    });
    calls.length = 0;
    withEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" }, () => {
      const result = capture();
      assert.equal(result.code, 2);
      assert.match(result.stderr, /fatal: detected dubious ownership in repository/);
      assert.ok(!calls.some((args) => args.includes(allowed)));
    });
  } finally { runner.mock.restore(); syncBuiltinESMExports(); }
});

for (const setting of ["diff.ignoreSubmodules", "submodule.mod.ignore", "worktree .gitmodules"]) {
  test(`map.json includes the same gitlink with ${setting}`, () => {
    const repo = repository(), dir = tmp(), checkout = join(dir, "checkout");
    writeFileSync(join(repo, ".gitmodules"), '[submodule "mod"]\n path = mod\n url = ./local\n');
    const first = commit(repo, "one");
    writeFileSync(join(repo, "file"), "two\n");
    const second = commit(repo, "two");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${first},mod`);
    git(repo, "commit", "-qm", "add module");
    git(repo, "update-index", "--cacheinfo", `160000,${second},mod`);
    git(repo, "commit", "-qm", "update module");
    const capture = () => {
      const out = tmp(), result = cli("map", "--repo", checkout, "--out", out, "--no-serve");
      assert.equal(result.code, 0, result.stderr);
      return read(join(out, "map.json"));
    };
    git(repo, "clone", "-q", "--local", repo, checkout);
    const expected = capture();
    assert.equal(JSON.parse(expected).commits[0].changes[0].path, "mod");
    renameSync(checkout, join(dir, "reference"));
    git(repo, "clone", "-q", "--local", repo, checkout);
    if (setting === "worktree .gitmodules") writeFileSync(join(checkout, ".gitmodules"), read(join(repo, ".gitmodules")) + " ignore = all\n");
    else git(checkout, "config", setting, "all");
    assert.equal(capture(), expected);
  });
}

test("both hunk readers require the map's attribute source and match the site's historical hunks", () => {
  const repo = repository();
  writeFileSync(join(repo, "note.txt"), "hello\n");
  writeFileSync(join(repo, ".gitattributes"), "*.txt -diff\n");
  const old = commit(repo, "binary rule");
  writeFileSync(join(repo, ".gitattributes"), "*.txt diff\n");
  commit(repo, "text rule");
  const map = readHistoryMap(repo), source = attributesOf(map);
  const oldCommit = map.commits.find((c) => c.sha === old)!;
  const index = oldCommit.changes.findIndex((ch) => ch.path === "note.txt");
  const site = JSON.parse(renderMapSite(map).get(`hunks/${old}/${index}.json`)!);
  // @ts-expect-error The JavaScript entry point must reject a missing attribute source too.
  assert.throws(() => readCommitHunks(repo, old), /map's attribute source/);
  // @ts-expect-error The file lookup has the same contract.
  assert.throws(() => readFileHunks(repo, old, "note.txt"), /map's attribute source/);
  assert.equal(site.diff, "text");
  assert.deepEqual(readCommitHunks(repo, old, source).get("note.txt"), site.hunks);
  assert.deepEqual(readFileHunks(repo, old, "note.txt", source), site.hunks);
  // A map produced by older Git keeps its empty-worktree fallback when reopened on newer Git.
  const fallback = { tip: old, unavailable: true };
  assert.deepEqual(readCommitHunks(repo, old, fallback).get("note.txt"), site.hunks);
  assert.deepEqual(readFileHunks(repo, old, "note.txt", fallback), site.hunks);
});
