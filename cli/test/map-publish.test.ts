import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { chmodSync, constants, mkdirSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { mapCommand } from "../src/map-cli.js";
import { cli, git, read, snapshot, tmp } from "./helpers.js";
import { commit } from "./map-helpers.js";

function fixture(parent = tmp()) {
  const repo = join(parent, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "file"), "first\n");
  const first = commit(repo, "first");
  writeFileSync(join(repo, "file"), "second\n");
  const second = commit(repo, "second");
  return { repo, first, second };
}

const generate = (repo: string, out: string, ref = "HEAD") => cli("map", "--repo", repo, "--out", out, "--ref", ref, "--no-serve");
const pair = (out: string) => snapshot(out);

test("publication refuses an output ancestor and a site pointing at a checkout ancestor", () => {
  const parent = tmp();
  const { repo } = fixture(parent);
  const external = tmp();
  symlinkSync(parent, join(external, "site"));
  for (const [out, path] of [[parent, parent], [external, join(external, "site")]] as const) {
    const result = generate(repo, out);
    assert.equal(result.code, 2, result.stdout);
    assert.ok(result.stderr.includes(path));
  }
  assert.equal(git(repo, "status", "--porcelain"), "");
  assert.equal(read(join(repo, "file")), "second\n");
});

test("a real site containing the checkout is refused before the first rename", (t) => {
  const out = tmp(), site = join(out, "site");
  mkdirSync(site);
  const { repo } = fixture(site);
  writeFileSync(join(site, "sentinel"), "unrelated");
  const guard = t.mock.method(fs, "renameSync", () => { throw new Error("unexpected publication"); });
  syncBuiltinESMExports();
  try {
    const result = generate(repo, out);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /outside repository/);
    assert.equal(guard.mock.callCount(), 0);
    assert.equal(read(join(site, "sentinel")), "unrelated");
    assert.equal(git(repo, "status", "--porcelain"), "");
  } finally { guard.mock.restore(); syncBuiltinESMExports(); }
});

test("publication preserves an unmarked site, a foreign map and unrelated siblings", () => {
  const { repo } = fixture();
  for (const name of ["site", "map.json"]) {
    const out = tmp(), target = join(out, name);
    if (name === "site") {
      mkdirSync(target);
      writeFileSync(join(target, "sentinel"), "unrelated site");
    } else writeFileSync(target, '{"schema":"another/1"}');
    mkdirSync(join(out, "sibling"));
    writeFileSync(join(out, "sibling", "sentinel"), "unrelated folder");
    const before = pair(out);
    const result = generate(repo, out);
    assert.equal(result.code, 2);
    assert.ok(result.stderr.includes(target));
    assert.deepEqual(pair(out), before);
  }
  const out = tmp();
  mkdirSync(join(out, "site"));
  assert.equal(generate(repo, out).code, 0);
  assert.equal(read(join(out, "site", ".tails-map-site")), "tails.map/1 site\n");
  assert.equal(generate(repo, out).code, 0);
});

test("a map schema tag on a malformed document does not authorize replacement", () => {
  const { repo } = fixture(), out = tmp(), target = join(out, "map.json");
  assert.equal(generate(repo, out).code, 0);
  const foreign = JSON.parse(read(target));
  delete foreign.commits[0].changes;
  writeFileSync(target, JSON.stringify(foreign));
  const before = pair(out), result = generate(repo, out);
  assert.equal(result.code, 2);
  assert.ok(result.stderr.includes(target));
  assert.deepEqual(pair(out), before);
});

test("publication refuses writable output or non-sticky ancestors and accepts a sticky parent", () => {
  const { repo } = fixture();
  const parent = tmp(), out = join(parent, "out");
  mkdirSync(out);
  chmodSync(out, 0o777);
  let result = generate(repo, out);
  assert.equal(result.code, 2);
  assert.ok(result.stderr.includes(out));
  chmodSync(out, 0o700);
  chmodSync(parent, 0o777);
  result = generate(repo, out);
  assert.equal(result.code, 2);
  assert.ok(result.stderr.includes(parent));
  assert.deepEqual(readdirSync(out), []);
  chmodSync(parent, 0o1777);
  assert.equal(generate(repo, out).code, 0);
});

test("staging is private and generated files use exclusive, no-follow creation", (t) => {
  const { repo } = fixture(), out = tmp();
  const opened: { path: string; flags: string | number }[] = [];
  const original = fs.openSync;
  const mock = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    opened.push({ path: String(args[0]), flags: args[1] });
    return original(...args);
  });
  let mode: number | undefined;
  const rename = fs.renameSync;
  const publish = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (basename(to) === "site") mode = statSync(basename(from) === "site" ? dirname(from) : from).mode & 0o777;
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    mapCommand(repo, { home: out, out, serve: false });
  } finally { mock.mock.restore(); publish.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(mode, 0o700);
  const output = opened.filter(({ path }) => /(?:\.json|\.html|\.tails-map-site)$/.test(path));
  assert.ok(output.some(({ path }) => path.endsWith("index.html")));
  for (const { path, flags } of output) {
    assert.equal(typeof flags, "number", path);
    const required = constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    assert.equal((Number(flags) & required), required, path);
  }
});

for (const timing of ["before rename", "after publication"] as const) {
  for (const swap of ["output", "staging"] as const) {
    test(`an identity change in ${swap} ${timing} restores the pair and the repository`, (t) => {
      const { repo, first, second } = fixture();
      const parent = tmp(), out = join(parent, "out");
      assert.equal(generate(repo, out, first).code, 0);
      const before = pair(out);
      let displaced = "", replacement = "";
      const exchange = () => {
        if (displaced) return;
        const name = readdirSync(out).find((s) => s.startsWith(".tails-map-"));
        replacement = swap === "output" ? out : join(out, name ?? "site");
        displaced = join(dirname(replacement), "displaced");
        renameSync(replacement, displaced);
        if (timing === "after publication") symlinkSync(tmp(), replacement, "dir");
        else mkdirSync(replacement);
        writeFileSync(join(replacement, "sentinel"), "replacement");
      };
      const rename = fs.renameSync;
      const mock = t.mock.method(fs, "renameSync", (from: string, to: string) => {
        rename(from, to);
        if (timing === "after publication" && basename(to) === "site") exchange();
      });
      syncBuiltinESMExports();
      try {
        assert.throws(() => mapCommand(repo, { home: out, out, ref: second, serve: false }, {
          beforeRename(_from, to) { if (timing === "before rename" && basename(to) === "site") exchange(); },
        }), /changed during publication/);
      } finally { mock.mock.restore(); syncBuiltinESMExports(); }
      assert.equal(read(join(replacement, "sentinel")), "replacement");
      if (swap === "staging") {
        assert.equal(fs.existsSync(displaced), false);
        assert.deepEqual(readdirSync(out).sort(), [basename(replacement), "map.json", "site"].sort());
        const restored = pair(out);
        restored.delete(`${basename(replacement)}/sentinel`);
        assert.deepEqual(restored, before);
      } else assert.deepEqual(pair(displaced), before);
      assert.equal(read(join(repo, "file")), "second\n");
      assert.equal(git(repo, "status", "--porcelain"), "");
    });
  }
}

test("a failed final rename restores both old artifacts byte for byte", (t) => {
  const { repo, first, second } = fixture(), out = tmp();
  assert.equal(generate(repo, out, first).code, 0);
  const before = pair(out);
  const rename = fs.renameSync;
  let injected = false;
  const mock = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!injected && basename(to) === "site") {
      injected = true;
      throw new Error("injected final rename failure");
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    const failure = generate(repo, out, second);
    assert.equal(failure.code, 2);
    assert.match(failure.stderr, /injected final rename failure/);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(pair(out), before);
  assert.equal(generate(repo, out, second).code, 0);
  assert.equal(JSON.parse(read(join(out, "map.json"))).head, second);
  assert.ok(read(join(out, "site", "index.html")).includes(second));
});

test("two publishers targeting one output cannot interleave their revisions", (t) => {
  const { repo, first, second } = fixture(), out = tmp();
  const rename = fs.renameSync;
  let other: ReturnType<typeof spawnSync> | undefined;
  const mock = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!other) {
      other = spawnSync(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)),
        "map", "--repo", repo, "--out", out, "--ref", second, "--no-serve"], { timeout: 10_000 });
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  try { assert.equal(generate(repo, out, first).code, 0); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(other?.status, 2);
  assert.match(String(other.stderr), /another map publication/);
  assert.equal(JSON.parse(read(join(out, "map.json"))).head, first);
  assert.ok(read(join(out, "site", "index.html")).includes(first));
  assert.equal(read(join(out, "site", "index.html")).includes(second), false);
  assert.deepEqual(readdirSync(out).sort(), ["map.json", "site"]);
});
