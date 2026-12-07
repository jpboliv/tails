// Exercise the tails map site in a real browser: two clicks reach a hunk, removed lines open the
// first parent's version, renames keep both paths and binary changes show no diff.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { run } from "../dist/src/cli.js";
import { serve } from "../dist/src/serve.js";

const temp = realpathSync(mkdtempSync(join(tmpdir(), "tails-map-browser-")));
const repo = join(temp, "repo");
const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=tails", "-c", "user.email=tails@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
const write = (path, content) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), content); };
const commit = (subject) => { git("add", "-A"); git("commit", "-q", "-m", subject); return git("rev-parse", "HEAD"); };

const app = ["import { format } from './util/format.js';", "", "export function total(items) {", "  let sum = 0;", "  for (const item of items) sum += item.price;", "  return format(sum);", "}", ""];
const removedLine = app[4];
const markup = "<img src=x onerror=alert(1)>.txt";
const subject = "<script>alert(3)</script> markup in a subject";
let root, edit;

function buildRepository() {
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  write("src/app.js", app.join("\n"));
  write("src/util/format.js", "export const format = (n) => n.toFixed(2);\n");
  write("docs/guide.md", "# Guide\n\nRead me.\n");
  write("shared/old/name.txt", "a file that moves\n");
  const moveText = Array.from({ length: 20 }, (_, i) => `row ${i}\n`).join("");
  write("shared/old/edited.txt", moveText);
  write("remove.txt", "a file that goes\n");
  write("logo.bin", Buffer.from([0, 1, 2, 3, 255]));
  for (let i = 0; i < 450; i++) {
    const name = "zz-" + String(i).padStart(3, "0") + ".txt";
    write(name, name + "\n");
    if (i < 250) write("wide/" + name, "nested " + name + "\n");
  }
  root = commit("root");
  app[4] = "  for (const item of items) sum += item.price * item.count;";
  write("src/app.js", app.join("\n"));
  write("src/util/format.js", "export const format = (n) => n.toFixed(2);\nexport const cents = (n) => Math.round(n * 100);\n");
  edit = commit("count items in the total");
  mkdirSync(join(repo, "shared", "new"));
  git("mv", "shared/old/name.txt", "shared/new/name.txt");
  git("mv", "shared/old/edited.txt", "shared/new/edited.txt");
  write("shared/new/edited.txt", moveText.replace("row 7", "updated row"));
  commit("move the name file");
  write("logo.bin", Buffer.from([0, 1, 2, 4, 255, 254]));
  commit("redraw the logo");
  unlinkSync(join(repo, "remove.txt"));
  commit("remove a file");
  write("empty.txt", "");
  commit("add an empty file");
  unlinkSync(join(repo, "empty.txt")); commit("delete an empty file");
  write("café/plain.txt", "plain\n");
  git("add", "café/plain.txt");
  const oddBlob = execFileSync("git", ["-C", repo, "hash-object", "-w", "--stdin"], { input: "odd\n" }).toString().trim();
  execFileSync("git", ["-C", repo, "update-index", "-z", "--index-info"], { input: Buffer.concat([
    Buffer.from(`100644 blob ${oddBlob}\tcafé/`), Buffer.from([255]), Buffer.from(".txt\0"),
  ]) });
  git("commit", "-q", "-m", "add two siblings");
  write(markup, "<script>alert(2)</script>\n");
  commit(subject);
}

let browser, server, base;
before(async () => {
  buildRepository();
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(run(["map", "--repo", repo, "--out", join(temp, "out"), "--no-serve"]), 0);
  } finally {
    console.log = log;
  }
  server = await serve(join(temp, "out", "site"), 0);
  base = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch({ env: { ...process.env, TMPDIR: temp } });
});
after(async () => {
  try {
    await browser?.close();
  } finally {
    try { if (server) await new Promise((resolve) => server.close(resolve)); }
    finally { rmSync(temp, { recursive: true, force: true }); }
  }
});

/** A page that fails the test on a script error, a dialog, or a request that leaves the site. */
async function withPage(body) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const problems = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("dialog", (dialog) => { problems.push(`dialog: ${dialog.message()}`); void dialog.dismiss(); });
  page.on("request", (request) => { if (!request.url().startsWith(base)) problems.push(`request: ${request.url()}`); });
  try { await body(page); assert.deepEqual(problems, []); } finally { await page.close(); }
}
const commitButton = (page, text) => page.locator("button.commit", { hasText: text });
const treeFile = (page, path) => page.locator(`.ftree button[data-path="${path}"]`);
const rows = (page) => page.locator(".dl").evaluateAll((all) => all.map((r) => [r.className, r.id, r.querySelector(".o").textContent, r.querySelector(".n").textContent, r.querySelector(".t").textContent]));

test("from the first view, a click on a commit and a click on one of its files show that file's hunk", async () => {
  await withPage(async (page) => {
    await page.goto(base);
    assert.equal(await page.locator(".hunk").count(), 0);
    await commitButton(page, "count items in the total").click();
    await treeFile(page, "src/app.js").click();
    await page.locator(".hunk").first().waitFor();
    assert.deepEqual(await page.locator(".hh").allTextContents(), ["@@ -2,6 +2,6 @@"]);
    const lines = await rows(page);
    assert.deepEqual(lines.filter(([kind]) => kind !== "dl context"), [
      ["dl deleted", `${edit}/0/L5`, "5", "", removedLine],
      ["dl added", `${edit}/0/R5`, "", "5", app[4]],
    ]);
    // Every line has an anchor, with its old and new line numbers.
    assert.deepEqual(lines.map(([, id]) => id), [`${edit}/0/R2`, `${edit}/0/R3`, `${edit}/0/R4`, `${edit}/0/L5`, `${edit}/0/R5`, `${edit}/0/R6`, `${edit}/0/R7`]);
    assert.deepEqual(lines.filter(([kind]) => kind === "dl context").map(([, , o, n]) => [o, n]), [["2", "2"], ["3", "3"], ["4", "4"], ["6", "6"], ["7", "7"]]);
    assert.match(await page.locator(".dhead").textContent(), /modified.*src\/app\.js.*\+1−1/);
    assert.equal(await page.locator(".ftree [aria-current]").getAttribute("data-path"), "src/app.js");
  });
});

test("the link on a removed line opens the first parent's version of the file at that line", async () => {
  await withPage(async (page) => {
    await page.goto(base);
    await commitButton(page, "count items in the total").click();
    await treeFile(page, "src/app.js").click();
    const link = page.locator(".dl.deleted .o a");
    assert.equal(await link.getAttribute("href"), `src/${edit}/0.html#L5`);
    await link.click();
    await page.waitForURL(`${base}src/${edit}/0.html#L5`);
    assert.equal(await page.locator(":target").getAttribute("id"), "L5");
    assert.equal(await page.locator("#L5 > span").textContent(), removedLine);
    assert.equal(await page.locator(".ln").count(), 7);
    assert.equal(await page.locator("h1").textContent(), "src/app.js");
    // Back returns to the same commit and file.
    await page.goBack();
    await page.locator(".hunk").first().waitFor();
    assert.equal(await commitButton(page, "count items in the total").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(".dl.deleted .t").textContent(), removedLine);
  });
});

test("a rename shows both paths, a binary change shows no diff, and deleted paths are marked", async () => {
  await withPage(async (page) => {
    await page.goto(base);
    assert.match(await treeFile(page, "remove.txt").textContent(), /deleted/);
    await commitButton(page, "move the name file").click();
    await treeFile(page, "shared/new/name.txt").click();
    await page.locator(".dhead .dpaths").waitFor();
    assert.deepEqual(await page.locator(".dhead .dpaths code").allTextContents(), ["shared/old/name.txt", "shared/new/name.txt"]);
    assert.match(await page.locator(".dhead").textContent(), /^renamed/);
    assert.match(await treeFile(page, "shared/old/name.txt").textContent(), /renamed away/);
    for (const dir of ["shared/", "shared/old/", "shared/new/"]) {
      const row = page.locator(`.ftree button[data-dir="${dir}"]`);
      assert.match(await row.getAttribute("class"), /changed/);
      assert.equal(await row.getAttribute("title"), "2 changed files");
      assert.equal(await row.locator(".ct").textContent(), "+1−1");
    }
    await page.getByText("No line changes: the content is the same at both paths.").waitFor();
    await commitButton(page, "redraw the logo").click();
    await treeFile(page, "logo.bin").click();
    await page.getByText("Binary file: Tails shows its status, not a diff.").waitFor();
    assert.equal(await page.locator(".hunk, .dl").count(), 0);
    assert.match(await page.locator(".dhead").textContent(), /modified.*logo\.bin.*binary/);
  });
});

test("directories collapse and expand, and show the sum of their changed descendants", async () => {
  await withPage(async (page) => {
    await page.goto(base);
    const src = page.locator('.ftree button[data-dir="src/"]');
    assert.equal(await src.getAttribute("aria-expanded"), "false");
    assert.equal(await treeFile(page, "src/app.js").count(), 0, "a closed folder renders no children");
    await src.click();
    assert.equal(await src.getAttribute("aria-expanded"), "true");
    assert.equal(await treeFile(page, "src/app.js").isVisible(), true);
    await src.click();
    assert.equal(await treeFile(page, "src/app.js").isVisible(), false);
    await commitButton(page, "count items in the total").click();
    assert.equal(await src.getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator('.ftree button[data-dir="src/"] .ct').textContent(), "+2−1");
    assert.equal(await page.locator('.ftree button[data-dir="src/util/"] .ct').textContent(), "+1−0");
    assert.match(await treeFile(page, "src/util/format.js").textContent(), /modified\+1−0/);
    assert.equal(await page.locator('.ftree button[data-dir="docs/"] .ct').textContent(), "");
    // The next commit's selection closes the folders that this one opened.
    await commitButton(page, "redraw the logo").click();
    assert.equal(await src.getAttribute("aria-expanded"), "false");
  });
});

test("repository text renders as text: a markup path and a script subject run nothing", async () => {
  await withPage(async (page) => {
    await page.goto(base);
    const newest = page.locator("button.commit").first();
    assert.match(await newest.textContent(), /<script>alert\(3\)<\/script> markup in a subject/);
    await newest.click();
    await page.locator(".ftree .file button").filter({ hasText: markup }).click();
    await page.locator(".hunk").first().waitFor();
    assert.equal(await page.locator(".dl.added .t").textContent(), "<script>alert(2)</script>");
    assert.equal(await page.locator(".dhead .dpaths code").textContent(), markup);
    assert.equal(await page.locator("main img").count(), 0);
    assert.equal(await page.evaluate(() => document.scripts.length), 4);
  });
});

test("a line anchor in the address opens its commit, its file and the line", async () => {
  await withPage(async (page) => {
    await page.goto(`${base}#${edit}/0/R5`);
    await page.locator(".dl.hl").waitFor();
    assert.equal(await page.locator(".dl.hl").getAttribute("id"), `${edit}/0/R5`);
    assert.equal(await commitButton(page, "count items in the total").getAttribute("aria-pressed"), "true");
    await page.locator(`.dl[id="${edit}/0/R6"] .n a`).click();
    // hashchange arrives after the click.
    await page.waitForFunction((id) => document.querySelector(".dl.hl")?.id === id, `${edit}/0/R6`);
    assert.equal(await page.locator(".dl.hl").count(), 1);
    assert.equal(await page.evaluate(() => location.hash), `#${edit}/0/R6`);
  });
});

test("a non-UTF-8 leaf and its UTF-8 sibling share their folder and its totals", async () => {
  await withPage(async (page) => {
    await page.goto(base);
    await commitButton(page, "add two siblings").click();
    const folder = page.locator('.ftree button[data-dir="café/"]');
    assert.equal(await folder.count(), 1);
    assert.equal(await folder.getAttribute("title"), "2 changed files");
    assert.equal(await folder.locator(".ct").textContent(), "+2−0");
    const names = await folder.locator("..").locator(".file .name").allTextContents();
    assert.deepEqual(names.sort(), ['"\\377.txt"', "plain.txt"]);
  });
});

test("empty added and deleted files describe their status", async () => {
  await withPage(async (page) => {
    await page.goto(base);
    for (const [subject, status] of [["add an empty file", "added"], ["delete an empty file", "deleted"]]) {
      await commitButton(page, subject).click();
      await treeFile(page, "empty.txt").click();
      await page.locator(".dbody .empty").filter({ hasNotText: "Loading" }).waitFor();
      assert.equal(await page.locator(".dbody .empty").textContent(), `An empty file was ${status}.`);
    }
  });
});

test("the layout lens compares snapshots and moves either timeline point by mouse or keyboard", async () => {
  await withPage(async (page) => {
    const reads = [];
    page.on("request", (r) => { if (r.url().includes("/hunks/")) reads.push(r.url()); });
    await page.goto(base);
    await page.getByRole("button", { name: "Compare layouts" }).click();
    const from = page.getByRole("slider", { name: "From commit" });
    const to = page.getByRole("slider", { name: "To commit" });
    await commitButton(page, "count items in the total").locator("..").getByRole("button", { name: "From", exact: true }).click();
    await commitButton(page, "redraw the logo").locator("..").getByRole("button", { name: "To", exact: true }).press("Enter");
    assert.match(await to.getAttribute("aria-valuetext"), /redraw the logo/);
    assert.match(await from.getAttribute("aria-valuetext"), /count items in the total/);
    const box = await to.boundingBox();
    // The slider includes the snapshot before the root. Click the "remove a file" point.
    const min = Number(await to.getAttribute("min")), max = Number(await to.getAttribute("max"));
    const index = Number(await commitButton(page, "remove a file").getAttribute("data-commit"));
    await to.click({ position: { x: 8 + (box.width - 16) * (max - index - min) / (max - min), y: box.height / 2 } });
    assert.match(await to.getAttribute("aria-valuetext"), /remove a file/);

    const marks = () => page.locator(".ftree [data-layout]").evaluateAll((buttons) =>
      Object.fromEntries(buttons.map(({ dataset: d }) => [d.path ?? d.dir, d.layout])));
    const moved = {
      "shared/new/": "added", "shared/new/edited.txt": "added", "shared/new/name.txt": "added",
      "shared/old/": "removed", "shared/old/edited.txt": "removed", "shared/old/name.txt": "removed",
    };
    assert.deepEqual(await marks(), { ...moved, "remove.txt": "removed" });
    await to.press("ArrowLeft");
    assert.match(await to.getAttribute("aria-valuetext"), /redraw the logo/);
    assert.deepEqual(await marks(), moved);
    await from.press("ArrowRight");
    assert.deepEqual(await marks(), {});
    assert.equal(await page.locator("[data-summary]").textContent(), "No layout changes");

    // Reverse the range. The transient empty file and the persistent shared folder stay unmarked.
    await to.press("Home");
    await to.press("ArrowRight");
    const reverse = Object.fromEntries(Object.entries(moved).map(([p, v]) => [p, v === "added" ? "removed" : "added"]));
    assert.deepEqual(await marks(), reverse);
    await from.press("End");
    assert.equal(await page.locator('[data-path="empty.txt"][data-layout], [data-dir="shared/"][data-layout]').count(), 0);
    assert.deepEqual(reads, []);
    await commitButton(page, "remove a file").click();
    assert.equal(await from.isVisible(), false);
    await treeFile(page, "remove.txt").click();
    await page.locator(".dl.deleted").waitFor();
  });
});

test("tree-ready marks a clickable tree with at most 200 mounted paths across expansion and paging", async () => {
  await withPage(async (page) => {
    await page.addInitScript(() => {
      const mark = performance.mark.bind(performance);
      performance.mark = (name, ...args) => {
        if (name === "tails:tree-ready") {
          const rows = [...document.querySelectorAll("[data-tree] button.row")];
          window.treeAtMark = { rows: rows.length, handlers: rows.filter((row) => typeof row.onclick === "function").length };
        }
        return mark(name, ...args);
      };
    });
    await page.goto(base);
    await page.waitForFunction(() => performance.getEntriesByName("tails:tree-ready", "mark").length === 1 &&
      performance.getEntriesByName("first-paint", "paint").length > 0);
    const at = await page.evaluate(() => ({
      ...window.treeAtMark,
      paint: performance.getEntriesByName("first-paint", "paint")[0].startTime,
      ready: performance.getEntriesByName("tails:tree-ready", "mark")[0].startTime,
    }));
    assert.equal(at.rows, 200);
    assert.equal(at.handlers, at.rows);
    assert.ok(at.paint <= at.ready, `first-paint ${at.paint} ms, tree-ready ${at.ready} ms`);
    const rows = page.locator("[data-tree] button.row");
    assert.equal(await rows.count(), 200);
    const wide = page.locator('[data-dir="wide/"]');
    await wide.focus();
    await wide.press("Enter");
    assert.equal(await wide.getAttribute("aria-expanded"), "true");
    assert.equal(await treeFile(page, "wide/zz-000.txt").isVisible(), true);
    assert.equal(await rows.count(), 200);
    const next = page.getByRole("button", { name: "Next paths" });
    await next.click();
    assert.equal(await treeFile(page, "wide/zz-249.txt").isVisible(), true);
    while (await next.isEnabled()) {
      await next.click();
      assert.ok(await rows.count() <= 200);
    }
    assert.equal(await treeFile(page, "zz-449.txt").isVisible(), true);
    await commitButton(page, "root").click();
    assert.ok(await rows.count() <= 200);
    assert.equal(await page.locator(".dchanges button").count(), 200);
  });
});

test("the lens marks every root file and folder added from before the root", async () => {
  const paths = git("ls-tree", "-r", "--name-only", root).split("\n");
  const expected = new Set(paths);
  for (const path of paths) {
    for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) expected.add(dir + "/");
  }
  await withPage(async (page) => {
    await page.goto(base);
    await page.getByRole("button", { name: "Compare layouts" }).click();
    const from = page.getByRole("slider", { name: "From commit" });
    await from.press("Home");
    assert.match(await from.getAttribute("aria-valuetext"), /^Before .* root$/);
    await commitButton(page, "root").locator("..").getByRole("button", { name: "To", exact: true }).click();
    const actual = [];
    const next = page.getByRole("button", { name: "Next paths" });
    for (;;) {
      const marks = await page.locator("[data-tree] [data-layout]").evaluateAll((buttons) =>
        buttons.map(({ dataset: d }) => [d.path ?? d.dir, d.layout]));
      for (const [path, status] of marks) { assert.equal(status, "added"); actual.push(path); }
      if (!await next.isEnabled()) break;
      await next.click();
    }
    assert.deepEqual(actual.sort(), [...expected].sort());
  });
});

test("lens changes open the page of the first marked node in tree order", async () => {
  const ordered = join(temp, "ordered");
  mkdirSync(ordered);
  const localGit = (...args) => execFileSync("git", ["-C", ordered, "-c", "user.name=tails", "-c", "user.email=tails@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" });
  localGit("init", "-q", "-b", "main");
  const add = (dir) => { mkdirSync(join(ordered, dir)); writeFileSync(join(ordered, dir, "file"), "text\n"); };
  const save = (subject) => { localGit("add", "."); localGit("commit", "-qm", subject); };
  for (let i = 0; i < 205; i++) add("middle-" + i);
  save("unchanged folders");
  add("aa"); save("add aa");
  add("zz"); save("add zz");
  assert.equal(run(["map", "--repo", ordered, "--out", join(temp, "out", "site", "ordered"), "--no-serve"]), 0);
  await withPage(async (page) => {
    await page.goto(base + "ordered/site/");
    await page.getByRole("button", { name: "Compare layouts" }).click();
    const from = page.getByRole("slider", { name: "From commit" });
    await from.press("ArrowRight");
    await from.press("ArrowLeft");
    assert.match(await page.locator("[data-tree-pages] output").textContent(), /^1–200 /);
    assert.equal(await treeFile(page, "aa/file").getAttribute("data-layout"), "added");
    await page.getByRole("button", { name: "Next paths" }).click();
    assert.equal(await treeFile(page, "zz/file").getAttribute("data-layout"), "added");
  });
});
