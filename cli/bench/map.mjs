// Cold application startup: a fresh CLI, output directory and Chromium process for every sample.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { cpus, release, tmpdir, totalmem, type } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { COMMITS, FILES, SEED, generateFixture } from "./fixture.mjs";

const RUNS = 20, LIMIT = 30, BUDGET_MS = 3000;
const cli = fileURLToPath(new URL("../dist/src/cli.js", import.meta.url));
const epoch = () => performance.timeOrigin + performance.now();

async function sample(repository, out, trace) {
  const start = epoch();
  const child = spawn(process.execPath, [cli, "map", "--repo", repository, "--limit", String(LIMIT),
    "--no-open", "--port", "0", "--out", out], {
    stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TRACE2_EVENT: trace },
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const lines = createInterface({ input: child.stdout });
  let stderr = "", browser, timeout;
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  try {
    const url = await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("Timed out waiting for the preview address")), 60_000);
      child.once("error", reject);
      closed.then((code) => reject(new Error(`tails map exited with ${code}: ${stderr.trim()}`)));
      lines.on("line", (line) => {
        const match = /^tails map: open (http:\/\/127\.0\.0\.1:\d+\/) /.exec(line);
        if (match) resolve(match[1]);
      });
    });
    clearTimeout(timeout);
    const serving = epoch();
    browser = await chromium.launch({ env: { ...process.env, TMPDIR: temp } });
    const page = await browser.newPage();
    await page.goto(url);
    await page.waitForFunction(() => performance.getEntriesByName("tails:tree-ready").length > 0);
    const times = await page.evaluate(() => {
      const time = (mark) => performance.timeOrigin + performance.getEntriesByName(mark)[0].startTime;
      return { render: time("tails:tree-start"), ready: time("tails:tree-ready") };
    });
    const first = page.locator("[data-tree] button[data-dir]").first();
    await first.click();
    assert.equal(await first.getAttribute("aria-expanded"), "true");
    const events = readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const git = events.filter((e) => e.event === "exit" && !e.sid.includes("/")).reduce((ms, e) => ms + 1000 * e.t_abs, 0);
    return { total: times.ready - start, git, cliOther: serving - start - git,
      load: times.render - serving, render: times.ready - times.render };
  } finally {
    clearTimeout(timeout);
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    try { await closed; } finally { await browser?.close(); }
  }
}

const temp = mkdtempSync(resolve(process.env.TAILS_BENCH_DIR || tmpdir(), "tails-map-bench-"));
try {
  const cpu = cpus();
  console.log(`${cpu[0].model}, ${cpu.length} logical cores, ${(totalmem() / 2 ** 30).toFixed(1)} GiB, ${type()} ${release()} ${process.arch}`);
  console.log(`Node ${process.version}, ${execFileSync("git", ["--version"], { encoding: "utf8" }).trim()}`);
  const { repository, head } = generateFixture(temp);
  console.log(`${FILES} files, ${COMMITS} commits, seed 0x${SEED.toString(16)}, HEAD ${head}, limit ${LIMIT}`);
  console.log("Milliseconds from CLI spawn to tails:tree-ready (fresh Chromium, OS cache retained)");
  const samples = [];
  for (let i = 1; i <= RUNS; i++) {
    const s = await sample(repository, join(temp, "out-" + i), join(temp, "git-" + i + ".jsonl"));
    samples.push(s);
    console.log(`Run ${i}: ${s.total.toFixed(1)} ms`);
  }
  samples.sort((a, b) => a.total - b.total);
  const at = (p) => samples[Math.ceil(samples.length * p) - 1];
  const p95 = at(0.95);
  console.log(`p50 ${at(0.5).total.toFixed(1)} ms, p95 ${p95.total.toFixed(1)} ms, budget < ${BUDGET_MS} ms`);
  console.log(`p95 sample: Git ${p95.git.toFixed(1)}, CLI startup and site writing ${p95.cliOther.toFixed(1)}, Chromium startup and page load ${p95.load.toFixed(1)}, tree render ${p95.render.toFixed(1)} ms`);
  if (p95.total >= BUDGET_MS) process.exitCode = 1;
} finally { rmSync(temp, { recursive: true, force: true }); }
