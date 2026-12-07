// fast-import builds the benchmark in a caller-owned temporary directory, without a checkout.
import { execFileSync } from "node:child_process";
import { closeSync, openSync, unlinkSync, writeSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";

export const FILES = 50_000, COMMITS = 20_000, SEED = 0x7461696c;
const PINNED_HEAD = "03617d64b625c876c1ff1863d664dd1b5e43d3e1";
const FILES_PER_MODULE = 200, EDITS = 4, FIRST_TIMESTAMP = 1_700_000_000;
const folders = ["src", "lib", "tests", "docs", "config"];
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined };

export function generateFixture(temp) {
  const repository = join(temp, "fixture.git");
  const git = (args, stdio = ["ignore", "pipe", "pipe"]) => execFileSync("git",
    ["-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], { cwd: temp, env: gitEnv, stdio, maxBuffer: 8 << 20 });
  git(["init", "--quiet", "--bare", "--template=", "--object-format=sha1", "-b", "main", repository]);
  const stream = join(temp, "history.fi");
  const fd = openSync(stream, "wx");
  let seed = SEED;
  const renamed = new Uint8Array(FILES);
  function path(id) {
    const module = String(Math.floor(id / FILES_PER_MODULE)).padStart(3, "0");
    const dir = folders[Math.floor((id % FILES_PER_MODULE) / 40)];
    return `module-${module}/${dir}/${renamed[id] ? "moved" : "file"}-${String(id).padStart(5, "0")}.js`;
  }
  function edit(id, revision) {
    const body = `// Module fixture, file ${id}\nexport function value() {\n  const revision = ${revision};\n  return ${id} + revision;\n}\n`;
    return `M 100644 inline ${path(id)}\ndata ${Buffer.byteLength(body)}\n${body}\n`;
  }
  try {
    for (let revision = 0; revision < COMMITS; revision++) {
      const subject = "Fixture revision " + revision;
      writeSync(fd, `commit refs/heads/main\ncommitter Tails <fixture@example.invalid> ${FIRST_TIMESTAMP + revision} +0000\ndata ${subject.length}\n${subject}\n`);
      if (revision === 0) {
        for (let id = 0; id < FILES; id++) writeSync(fd, edit(id, revision));
      } else {
        const ids = new Set();
        while (ids.size < EDITS) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          ids.add(seed % FILES);
        }
        let changes = "";
        for (const id of ids) {
          if (!changes && revision % 16 === 0) {
            const old = path(id);
            renamed[id] ^= 1;
            changes += `R ${old} ${path(id)}\n`;
          }
          changes += edit(id, revision);
        }
        writeSync(fd, changes);
      }
      writeSync(fd, "\n");
    }
    writeSync(fd, "done\n");
    const input = openSync(stream, "r");
    try { git(["-C", repository, "fast-import", "--quiet", "--done"], [input, "ignore", "pipe"]); }
    finally { closeSync(input); }
  } finally { closeSync(fd); unlinkSync(stream); }
  const count = Number(git(["-C", repository, "rev-list", "--count", "HEAD"]));
  const names = git(["-C", repository, "ls-tree", "-r", "-z", "--name-only", "HEAD"]);
  if (count !== COMMITS || names.toString().split("\0").length - 1 !== FILES) throw new Error("Unexpected fixture size");
  const head = git(["-C", repository, "rev-parse", "HEAD"]).toString().trim();
  if (head !== PINNED_HEAD) throw new Error(`Fixture HEAD ${head} differs from pinned ${PINNED_HEAD}`);
  return { repository, head };
}
