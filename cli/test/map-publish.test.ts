import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs, { chmodSync, constants, mkdirSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { featureCommand } from "../src/feature-cli.js";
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
  assert.match(result.stderr, /group-write.*other-write/);
  assert.match(result.stderr, /chmod g-w,o-w/);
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

test("two publishers targeting one output cannot interleave their revisions", () => {
  const { repo, first, second } = fixture(), out = tmp();
  let other: ReturnType<typeof spawnSync> | undefined;
  assert.equal(mapCommand(repo, { home: out, out, ref: first, serve: false }, {
    beforeRename() {
      other ??= spawnSync(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)),
        "map", "--repo", repo, "--out", out, "--ref", second, "--no-serve"], { timeout: 10_000 });
    },
  }), 0);
  assert.equal(other?.status, 2);
  assert.match(String(other.stderr), /another map publication/);
  assert.ok(String(other.stderr).includes(join(out, ".tails-map.lock")));
  assert.match(String(other.stderr), /deleted when no other tails map runs/);
  assert.ok(String(other.stderr).includes(`rm -r '${join(out, ".tails-map.lock")}'`), String(other.stderr));
  assert.equal(JSON.parse(read(join(out, "map.json"))).head, first);
  assert.ok(read(join(out, "site", "index.html")).includes(first));
  assert.equal(read(join(out, "site", "index.html")).includes(second), false);
  assert.deepEqual(readdirSync(out).sort(), ["map.json", "site"]);
});

test("the next publisher recovers a SIGKILL before each rename and leaves one matching pair", () => {
  const { repo, first, second } = fixture(), out = tmp(), reference = tmp();
  assert.equal(generate(repo, reference, second).code, 0);
  const worker = `import { mapCommand } from ${JSON.stringify(new URL("../src/map-cli.js", import.meta.url).href)};
    const [repo, out, ref, at] = process.argv.slice(1);
    let count = 0;
    mapCommand(repo, { out, home: out, ref, serve: false }, {
      beforeRename() { if (++count === Number(at)) process.kill(process.pid, "SIGKILL"); }
    });`;
  for (const at of ["1", "2", "3", "4"]) {
    assert.equal(generate(repo, out, first).code, 0);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", worker, repo, out, second, at]);
    assert.equal(child.signal, "SIGKILL", String(child.stderr));
    const next = generate(repo, out, second);
    assert.equal(next.code, 0, next.stderr);
    assert.deepEqual(readdirSync(out).sort(), ["map.json", "site"]);
    assert.deepEqual(pair(out), pair(reference));
  }
});

test("site generation completes before taking the publication lock", (t) => {
  const { repo } = fixture(), out = tmp(), seen: boolean[] = [];
  const original = fs.openSync;
  const mock = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (String(args[0]).endsWith("/site/index.html")) seen.push(fs.existsSync(join(out, ".tails-map.lock")));
    return original(...args);
  });
  syncBuiltinESMExports();
  try { assert.equal(generate(repo, out).code, 0); } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(seen, [false]);
});

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
function interruptAt(repo: string, out: string, ref: string, body: string) {
  const preload = `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
    const out = ${JSON.stringify(out)};
    ${body}
    syncBuiltinESMExports();`;
  return spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(preload), cliPath,
    "map", "--repo", repo, "--out", out, "--ref", ref, "--no-serve"], { encoding: "utf8", timeout: 15_000 });
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`${signal} to the process group during a Git patch read preserves the previous pair`, async () => {
    const { repo, first, second } = fixture(), out = tmp(), bin = tmp();
    assert.equal(generate(repo, out, first).code, 0);
    const before = pair(out), wrapper = join(bin, "git"), reading = wrapper + ".reading";
    writeFileSync(reading, "");
    writeFileSync(wrapper, `#!/bin/sh
for arg do
  if [ "$arg" = "-p" ] && [ ! -s "$0.reading" ]; then
    echo ready > "$0.reading"
    sleep 5
    break
  fi
done
PATH="$TAILS_TEST_PATH" exec git "$@"
`, { mode: 0o755 });
    const watcher = fs.watch(reading);
    try {
      const child = spawn(process.execPath, [cliPath, "map", "--repo", repo, "--out", out, "--ref", second, "--no-serve"], {
        detached: true, stdio: ["ignore", "ignore", "pipe"], timeout: 15_000, killSignal: "SIGKILL",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TAILS_TEST_PATH: process.env.PATH },
      });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      watcher.once("change", () => process.kill(-child.pid!, signal));
      const [code, received] = await once(child, "close");
      assert.equal(received, signal, `exit ${code}, stderr ${stderr}`);
      assert.equal(stderr, "");
      assert.deepEqual(readdirSync(out).sort(), ["map.json", "site"]);
      assert.deepEqual(pair(out), before);
    } finally { watcher.close(); }
  });
}

for (const signal of ["SIGINT", "SIGTERM", "SIGKILL"] as const) {
  test(`${signal} during site generation leaves a clean pair on restart`, () => {
    const { repo, first, second } = fixture(), out = tmp(), reference = tmp();
    assert.equal(generate(repo, out, first).code, 0);
    const before = pair(out);
    const child = interruptAt(repo, out, second, `
      const open = fs.openSync;
      fs.openSync = (path, ...args) => {
        const fd = open(path, ...args);
        if (String(path).endsWith("/site/index.html")) process.kill(process.pid, "${signal}");
        return fd;
      };`);
    assert.equal(child.signal, signal, child.stderr);
    if (signal !== "SIGKILL") assert.deepEqual(pair(out), before, "the caught signal removed staging before exit");
    const next = generate(repo, out, second);
    assert.equal(next.code, 0, next.stderr);
    assert.deepEqual(readdirSync(out).sort(), ["map.json", "site"]);
    assert.equal(generate(repo, reference, second).code, 0);
    assert.deepEqual(pair(out), pair(reference));
  });
}

test("SIGKILL just after lock release finds staging already removed", () => {
  const { repo, first, second } = fixture(), out = tmp();
  assert.equal(generate(repo, out, first).code, 0);
  const child = interruptAt(repo, out, second, `
    const rmdir = fs.rmdirSync;
    fs.rmdirSync = (path, ...args) => {
      const result = rmdir(path, ...args);
      if (String(path).endsWith("/.tails-map.lock")) process.kill(process.pid, "SIGKILL");
      return result;
    };`);
  assert.equal(child.signal, "SIGKILL", child.stderr);
  const atRelease = readdirSync(out).sort();
  const next = generate(repo, out, second);
  assert.equal(next.code, 0, next.stderr);
  assert.deepEqual(atRelease, ["map.json", "site"]);
  assert.deepEqual(readdirSync(out).sort(), ["map.json", "site"]);
});

test("recovery keeps the installed pair when staging cleanup only partly removed the old site", () => {
  const { repo, first, second } = fixture(), out = tmp(), reference = tmp();
  assert.equal(generate(repo, out, first).code, 0);
  assert.equal(generate(repo, reference, second).code, 0);
  const child = interruptAt(repo, out, second, `
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (String(to).endsWith("/site")) {
        const stage = fs.readdirSync(out).find(n => /^\\.tails-map-/.test(n));
        fs.unlinkSync(out + "/" + stage + "/old-site/index.html");
        process.kill(process.pid, "SIGKILL");
      }
    };`);
  assert.equal(child.signal, "SIGKILL", child.stderr);
  // Stop the next writer after recovery but before its own first rename.
  assert.throws(() => mapCommand(repo, { home: out, out, ref: first, serve: false }, {
    beforeRename() { throw new Error("inspect recovered pair"); },
  }), /inspect recovered pair/);
  assert.deepEqual(pair(out), pair(reference));
});

for (const artifact of ["site", "map.json"]) {
  test(`an unowned ${artifact} is refused before writing any site file`, (t) => {
    const { repo } = fixture(), out = tmp();
    if (artifact === "site") {
      mkdirSync(join(out, artifact));
      writeFileSync(join(out, artifact, "mine"), "keep");
    } else writeFileSync(join(out, artifact), "{}");
    const original = fs.openSync, writes: string[] = [];
    const mock = t.mock.method(fs, "openSync", (...args: Parameters<typeof original>) => {
      if (typeof args[1] === "number" && (args[1] & constants.O_CREAT) && String(args[0]).includes("/site/")) writes.push(String(args[0]));
      return original(...args);
    });
    syncBuiltinESMExports();
    try {
      const result = generate(repo, out);
      assert.equal(result.code, 2);
      assert.ok(result.stderr.includes(join(out, artifact)));
      assert.deepEqual(writes, []);
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  });
}

test("the locked ownership check catches a foreign site arriving during generation", (t) => {
  const { repo } = fixture(), out = tmp(), original = fs.openSync;
  const mock = t.mock.method(fs, "openSync", (...args: Parameters<typeof original>) => {
    if (String(args[0]).endsWith("/site/index.html")) {
      mkdirSync(join(out, "site")); writeFileSync(join(out, "site/mine"), "keep");
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    const result = generate(repo, out);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /no .tails-map-site marker/);
    assert.deepEqual([...pair(out)], [["site/mine", "keep"]]);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

function inode(path: string): string {
  const { dev, ino } = fs.lstatSync(path, { bigint: true });
  return `${dev}:${ino}`;
}

function processOwner(pid: number, stage: string) {
  const linux = process.platform === "linux" ? {
    bootId: read("/proc/sys/kernel/random/boot_id").trim(), pidNamespace: fs.readlinkSync("/proc/self/ns/pid"),
    startTime: /^\d+ \(.*\) \S (?:\S+ ){18}(\d+)/s.exec(read("/proc/self/stat"))![1]!,
  } : { startTime: String(performance.timeOrigin) };
  return { host: hostname(), platform: process.platform, pid, stage: inode(stage), ...linux };
}

test("staging and lock owners record the same process identity", () => {
  const { repo } = fixture(), out = tmp();
  mapCommand(repo, { home: out, out, serve: false }, { beforeRename() {
    const lock = join(out, ".tails-map.lock"), [name] = readdirSync(lock);
    const stage = join(out, name!), marker = join(stage, "owner.json");
    assert.ok(fs.existsSync(marker), "staging owner missing");
    const owner = JSON.parse(read(marker));
    assert.deepEqual(owner, processOwner(process.pid, stage));
    const { fresh, ...token } = JSON.parse(read(join(lock, name!)));
    assert.ok(fresh.site && fresh["map.json"]);
    assert.deepEqual(token, owner);
  } });
});

for (const field of ["bootId", "pidNamespace", "startTime"] as const) {
  test(`Linux refuses a dead PID with an unverifiable ${field}`, { skip: process.platform !== "linux" }, () => {
    const { repo } = fixture(), out = tmp(), name = ".tails-map-AbCd12", stage = join(out, name), lock = join(out, ".tails-map.lock");
    mkdirSync(lock); mkdirSync(stage);
    const pid = spawnSync(process.execPath, ["-e", ""]).pid;
    const owner = { ...processOwner(pid, stage), [field]: field === "startTime" ? undefined : "different" };
    const token = { ...owner, fresh: { "map.json": "1:2", site: "1:3" } };
    writeFileSync(join(lock, name), JSON.stringify(token));
    writeFileSync(join(stage, "owner.json"), JSON.stringify(owner));
    const before = pair(out), result = generate(repo, out);
    assert.equal(result.code, 2, result.stdout);
    assert.ok(result.stderr.includes(`rm -r '${lock}' '${stage}'`), result.stderr);
    assert.deepEqual(pair(out), before);
  });
}

test("Linux recovers a reused PID only when the recorded start time differs", { skip: process.platform !== "linux" }, () => {
  const { repo } = fixture(), out = tmp(), name = ".tails-map-GhIj34", stage = join(out, name), lock = join(out, ".tails-map.lock");
  mkdirSync(lock); mkdirSync(stage);
  const owner = { ...processOwner(process.pid, stage), startTime: "0" };
  writeFileSync(join(lock, name), JSON.stringify({ ...owner, fresh: { "map.json": "1:2", site: "1:3" } }));
  const result = generate(repo, out);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(readdirSync(out).sort(), ["map.json", "site"]);
});

test("macOS records its own start and defers recovery of a live PID with a different timestamp", () => {
  const { repo } = fixture(), out = tmp(), lock = join(out, ".tails-map.lock");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    mapCommand(repo, { home: out, out, serve: false }, { beforeRename() {
      const name = readdirSync(lock)[0]!;
      assert.deepEqual(JSON.parse(read(join(out, name, "owner.json"))), processOwner(process.pid, join(out, name)));
    } });
    const name = ".tails-map-AbCd12", stage = join(out, name);
    mkdirSync(lock); mkdirSync(stage);
    writeFileSync(join(lock, name), JSON.stringify({ ...processOwner(process.pid, stage),
      startTime: "0", fresh: { "map.json": "1:2", site: "1:3" } }));
    const before = pair(out), result = generate(repo, out);
    assert.equal(result.code, 2, result.stdout);
    assert.ok(result.stderr.includes(lock));
    assert.deepEqual(pair(out), before);
  } finally { Object.defineProperty(process, "platform", platform); }
});

test("the locked staging sweep removes only directories of verified dead owners", () => {
  const { repo } = fixture(), out = tmp(), dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const cases = ["dead", "live", "foreign", "unmarked", "wrong-inode"] as const;
  const keep: string[] = [];
  for (const [i, kind] of cases.entries()) {
    const name = ".tails-map-stage" + i, stage = join(out, name);
    mkdirSync(stage);
    const owner = processOwner(kind === "live" ? process.pid : dead, stage);
    if (kind === "foreign") owner.host += "-remote";
    if (kind === "wrong-inode") owner.stage = "0:0";
    if (kind !== "unmarked") writeFileSync(join(stage, "owner.json"), JSON.stringify(owner));
    if (kind !== "dead") keep.push(name);
  }
  const result = generate(repo, out);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(readdirSync(out).sort(), [...keep, "map.json", "site"].sort());
});

for (const kind of ["truncated", "non-file", "changed stage", "symlink stage", "unverified owner", "occupied backup", "occupied stage"]) {
  test(`the ${kind} recovery record names both paths and the safe deletion condition`, () => {
    const { repo } = fixture(), out = tmp(), name = ".tails-map-AbCd12", stage = join(out, name);
    const journal = join(out, ".tails-map.recover-" + name);
    assert.equal(generate(repo, out).code, 0);
    if (kind === "symlink stage") symlinkSync(tmp(), stage); else mkdirSync(stage);
    const owner = processOwner(spawnSync(process.execPath, ["-e", ""]).pid, stage);
    const fresh = { "map.json": "1:2", site: "1:3" };
    if (kind === "changed stage") owner.stage = "0:0";
    if (kind === "unverified owner") owner.host += "-foreign";
    if (kind === "occupied backup") writeFileSync(join(stage, "old-map.json"), "backup");
    if (kind === "occupied stage") {
      fresh["map.json"] = inode(join(out, "map.json"));
      writeFileSync(join(stage, "map.json"), "mine");
    }
    if (kind === "non-file") mkdirSync(journal);
    else writeFileSync(journal, kind === "truncated" ? "{" : JSON.stringify({ ...owner, fresh }));
    const before = pair(out), result = generate(repo, out);
    assert.equal(result.code, 2, result.stdout);
    for (const path of [journal, stage]) assert.ok(result.stderr.includes(path), result.stderr);
    assert.match(result.stderr, /both can be deleted when no other tails map runs/i);
    assert.deepEqual(pair(out), before);
  });
}

test("an unmarked default site gives the upgrade path and preserves its contents", () => {
  const { repo } = fixture(), home = tmp();
  const run = () => cli("map", "--repo", repo, "--home", home, "--no-serve");
  const first = run();
  assert.equal(first.code, 0, first.stderr);
  const site = dirname(first.stdout.split("\n")[1]!);
  fs.unlinkSync(join(site, ".tails-map-site"));
  const before = snapshot(site), again = run();
  assert.equal(again.code, 2);
  assert.ok(again.stderr.includes(`${site} has no .tails-map-site marker. If an earlier tails map wrote it, delete it and run again; otherwise pass --out <another folder>.`), again.stderr);
  assert.deepEqual(snapshot(site), before);
});

test("unsupported platforms refuse before reading Git or creating the output", () => {
  const parent = tmp(), out = join(parent, "out");
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
    assert.throws(() => mapCommand(join(parent, "no-repo"), { home: out, serve: false }), /Linux and macOS only/);
  } finally { Object.defineProperty(process, "platform", descriptor); }
  assert.deepEqual(readdirSync(parent), []);
});

test("feature creates a private Tails home and the default map works under umask 002", async () => {
  const { repo } = fixture(), home = join(tmp(), "home");
  const previous = process.umask(0o002);
  try {
    const code = await featureCommand(["new"], {
      name: "One", home, port: 0, open: false, serve: false, prs: [],
      links: { prd: ["https://github.com/acme/docs/blob/main/prds/ONE-1.md"], tdd: [], tests: [] },
    }, { commit: () => "1".repeat(40), file: () => "# One\n", pull: () => { throw new Error("unexpected pull request"); }, pullFiles: () => [] });
    assert.equal(code, 0);
    const result = cli("map", "--repo", repo, "--home", home, "--no-serve");
    assert.equal(result.code, 0, result.stderr);
    for (const dir of [home, join(home, "maps"), dirname(result.stdout.split("\n")[0]!)]) {
      assert.equal(statSync(dir).mode & 0o777, 0o700, dir);
    }
  } finally { process.umask(previous); }
});

test("native path spelling and a pinned directory inode identify the same output", (t) => {
  const { repo } = fixture(), parent = tmp(), actual = join(parent, "actual"), alias = join(parent, "ALIAS");
  mkdirSync(actual);
  symlinkSync(actual, alias, "dir");
  const out = join(actual, "out");
  mkdirSync(out);
  const native = fs.realpathSync.native;
  const mock = t.mock.method(fs.realpathSync, "native", (path: fs.PathLike) => {
    const canonical = native(path);
    return canonical === out ? join(alias, "out") : canonical;
  });
  try {
    const result = generate(repo, out);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(readdirSync(out).sort(), ["map.json", "site"]);
  } finally { mock.mock.restore(); }
});

test("an owned version 1 map accepts unknown optional keys at every level", () => {
  const { repo } = fixture(), out = tmp(), path = join(out, "map.json");
  assert.equal(generate(repo, out).code, 0);
  const map = JSON.parse(read(path));
  map.attributes ??= {};
  for (const record of [map, map.attributes, map.commits[0], map.commits[0].changes[0], map.files[0]]) {
    record.futureOption = { enabled: true };
  }
  writeFileSync(path, JSON.stringify(map));
  const result = generate(repo, out);
  assert.equal(result.code, 0, result.stderr);
});
