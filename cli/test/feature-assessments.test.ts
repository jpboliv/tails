import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { assessedRequirements, assessFreshness, featureSnapshots, importAssessment, prepareFeatureAssessment, readAssessments, type StoredAssessment } from "../src/feature-assessments.js";
import { buildFeature, parseFeature, type GitHub, type PullRequest } from "../src/feature.js";
import { renderFeature } from "../src/feature-cli.js";
import { buildIndex } from "../src/indexer.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { assessment, CODE_SHA, deviating, LOCATION, SPEC_SHA } from "./assessment-fixture.js";
import { read, tmp } from "./helpers.js";
import { main } from "../src/cli.js";
import { conformancePage } from "../src/assessment-site.js";

const YAML = "name: Queue\ntdd: https://github.com/acme/docs/pull/2\nimplementation:\n  - https://github.com/acme/api/pull/9\n  - https://github.com/acme/api/pull/10\n";
const DOC = "# Queue design\n\nRecord IDs: `WL-<n>`.\n\n- **WL-01** Join returns 201.\n";
const PROPOSED = "c".repeat(40);

function github(): GitHub {
  return {
    pull: ({ owner, repo, number }): PullRequest => ({ repo: `${owner}/${repo}`, url: `https://github.com/${owner}/${repo}/pull/${number}`, number, title: "Queue", state: repo === "docs" ? "open" : "draft", author: "ana", headSha: repo === "docs" ? PROPOSED : CODE_SHA, baseRef: "main", updatedAt: "2026-11-04T10:00:00Z" }),
    pullFiles: () => [{ path: "tdds/queue.md", status: "modified" }],
    file: (_owner, _repo, ref) => ref === PROPOSED ? DOC.replace("201", "200") : DOC,
    commit: () => SPEC_SHA,
  };
}
const stored = (a = assessment(), id = "d".repeat(64)): StoredAssessment => ({ id, assessment: a, report: "# Original review\n" });
const feature = () => buildFeature(parseFeature(YAML, "queue.yml"), "queue", github());
const home = () => { const h = tmp(); writeFileSync(join(h, "queue.yml"), YAML); return h; };

test("feature handoff pins baseline and proposed specs and uses the project's selected skill", () => {
  const h = home();
  const repo = tmp();
  writeFileSync(join(repo, "selected.md"), "# Team conformance\nRead references/rules.md.\n");
  writeFileSync(join(repo, ".tails.yml"), "skills:\n  conformance: selected.md\n");
  const out = join(tmp(), "task");
  prepareFeatureAssessment(h, "queue", repo, "https://github.com/acme/api/pull/9", out, github());
  const context = JSON.parse(read(join(out, "context.json")));
  assert.equal(context.pr.headSha, CODE_SHA);
  assert.deepEqual(context.sources.map((s: { purpose: string; revision: string }) => [s.purpose, s.revision]), [["proposed", PROPOSED], ["baseline", SPEC_SHA]]);
  assert.match(read(join(out, "skill.md")), /Team conformance/);
  assert.match(read(join(out, "prompt.md")), /feature import queue/);
  assert.equal(JSON.parse(read(join(out, "result.schema.json"))).$id, "tails.verdict/2");
  assert.throws(() => prepareFeatureAssessment(h, "queue", repo, undefined, join(tmp(), "task"), github()), /choose one linked/);
});

test("import is immutable, idempotent, feature-bound and survives report refresh", () => {
  const h = home();
  const task = tmp();
  const file = join(task, "result.json");
  writeFileSync(file, JSON.stringify(deviating()));
  writeFileSync(join(task, "report.md"), "# The team's full review\n<script>alert(1)</script>");
  const id = importAssessment(h, "queue", file);
  assert.equal(importAssessment(h, "queue", file), id);
  assert.equal(readAssessments(h, "queue").assessments.length, 1);
  const report = renderFeature(h, "queue", github(), "now");
  const html = read(join(report.dir, "site/conformance.html"));
  assert.match(html, /Does not conform — 1 decision needed/);
  assert.match(html, /Option A — change the PR/);
  assert.match(html, /Option B — update the specs/);
  assert.doesNotMatch(html.split("<h2>acme/api#9")[0]!, /Join returns 200/, "the breakdown describes the assessed baseline, not the proposed head");
  assert.match(html, /acme\/api\/blob\/b{40}\/src\/queue.ts#L8/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;alert/);
  assert.match(read(join(report.dir, "site/index.html")), /conformance.html/);
  renderFeature(h, "queue", github(), "later");
  assert.equal(readAssessments(h, "queue").assessments.length, 1);
  writeFileSync(file, JSON.stringify({ ...assessment(), pr: { ...assessment().pr, number: 99 } }));
  assert.throws(() => importAssessment(h, "queue", file), /not an implementation PR/);
  assert.equal(readFileSync(join(h, "assessments/queue", `${id}.json`), "utf8"), JSON.stringify(deviating(), null, 2) + "\n");
});

test("freshness checks code and baseline revisions and retains unverified external sources", () => {
  const f = feature();
  const snapshots = featureSnapshots(f, github());
  assert.equal(assessFreshness([stored()], f, snapshots)[0]!.freshness, "current");
  assert.equal(assessFreshness([stored({ ...assessment(), pr: { ...assessment().pr, head_sha: "e".repeat(40) } })], f, snapshots)[0]!.freshness, "outdated");
  assert.equal(assessFreshness([stored()], f, snapshots.map((s) => s.purpose === "baseline" ? { ...s, revision: PROPOSED } : s))[0]!.freshness, "outdated");
  const tracker = { ...assessment(), sources: [...assessment().sources, { key: "ticket", kind: "ticket" as const, location: "https://linear.app/acme/issue/APP-1", revision: "2026-11-04", purpose: "baseline" as const }] };
  const runs = assessFreshness([stored(tracker)], f, snapshots);
  assert.equal(runs[0]!.freshness, "unverified");
  assert.equal(runs[0]!.codeSpecFreshness, "current");
  const index = buildIndex(f.docs.map((doc) => ({ ...doc, text: DOC })), DEFAULT_CONFIG);
  const row = assessedRequirements(index, runs)[0]!;
  assert.equal(row.outcome, "unassessed");
  assert.equal(row.evidence[0]!.result.verdict, "met", "the reviewed outcome stays visible without counting as current evidence");
  const html = conformancePage(index, runs, "Queue", ["acme/api#9", "acme/api#10"]);
  assert.match(html, /Code\/spec revisions: current/);
  assert.match(html, /Met · unverified inputs/);
  assert.match(html, /acme\/api#9: Assessment retained; inputs need verification/);
  assert.match(html, /acme\/api#10: No readable assessment imported/);
  assert.match(html, /0 of 1 indexed or reviewed requirements have Met outcomes/);
  assert.doesNotMatch(html, /class="chip ok"|need a current, checkable assessment/);
  assert.equal(assessFreshness([stored(tracker)], f, snapshots.map((s) => ({ ...s, revision: PROPOSED })))[0]!.codeSpecFreshness, "outdated");
});

test("aggregation preserves conflicting PR scopes and excludes stale or superseded reviews", () => {
  const f = feature();
  const ix = buildIndex(f.docs, DEFAULT_CONFIG, { group: "queue" });
  const snapshots = featureSnapshots(f, github());
  const other = { ...deviating(), pr: { ...assessment().pr, number: 10 } };
  const mixed = assessFreshness([stored(), stored(other, "e".repeat(64))], f, snapshots);
  const row = assessedRequirements(ix, mixed).find((r) => r.source === LOCATION)!;
  assert.equal(row.outcome, "mixed");
  assert.equal(row.evidence.length, 2);
  const newer = { ...deviating(), checked_at: "2026-11-04T11:00:00Z" };
  const runs = assessFreshness([stored(), stored(newer, "e".repeat(64))], f, snapshots);
  assert.equal(runs[0]!.superseded, true);
  assert.equal(assessedRequirements(ix, runs)[0]!.outcome, "deviates");
  assert.equal(assessedRequirements(ix, runs)[0]!.evidence.length, 2, "superseded evidence remains linked");
  assert.equal(assessedRequirements(ix, assessFreshness([stored()], f, []))[0]!.outcome, "unassessed");
});

test("ticket-defined scope cannot contribute current evidence when the ticket was unavailable", () => {
  const f = feature();
  const a = assessment();
  // The agent may label the scope inferred because the ticket it names could not be read.
  for (const basis of ["ticket", "inferred"] as const) {
    const [run] = assessFreshness([stored({
      ...a, scope: { basis, tickets: ["APP-1"], description: "APP-1 unavailable; scope from the diff" },
      not_checked: [{ source: "APP-1", reason: "Ticket unavailable" }],
    })], f, featureSnapshots(f, github()));
    assert.equal(run!.codeSpecFreshness, "current", basis);
    assert.equal(run!.freshness, "unverified", basis);
    assert.match(run!.reasons.join("\n"), /APP-1.*unverified/, basis);
    assert.equal(assessedRequirements(buildIndex(f.docs, DEFAULT_CONFIG), [run!])[0]?.outcome, "unassessed", basis);
  }
  // An inferred scope that names no ticket is still current.
  assert.equal(assessFreshness([stored()], f, featureSnapshots(f, github()))[0]!.freshness, "current");
});

test("a classic feature report refreshes when its conformance baseline cannot be used", () => {
  const BROKEN = "# Queue design\n\nRecord IDs: `WL-<n>`.\n\n- **WL-01** Join returns 201.\n- **WL-01** Leave returns 204.\n";
  const FIXED = "# Queue design\n\nRecord IDs: `WL-<n>`.\n\n- **WL-01** Join returns 201.\n- **WL-02** Leave returns 204.\n";
  // The last entry is an imported review's freshness: an unindexable baseline is still the revision it reviewed.
  const cases: [string, (gh: GitHub) => void, RegExp, string][] = [
    // The docs PR fixes a duplicate ID that is still on its base branch.
    ["base indexing error", (gh) => { gh.file = (_o, _r, ref) => ref === PROPOSED ? FIXED : BROKEN; }, /Conformance baseline indexing unavailable: .*WL-01 is already defined/, "current"],
    ["unresolved base commit", (gh) => { gh.commit = () => null; }, /Conformance baseline unavailable: acme\/docs@main: cannot resolve the conformance baseline/, "unverified"],
  ];
  for (const [name, breakBaseline, note, freshness] of cases) {
    for (const imported of [false, true]) {
      const h = home();
      if (imported) {
        const file = join(tmp(), "result.json");
        writeFileSync(file, JSON.stringify(assessment()));
        importAssessment(h, "queue", file);
      }
      const gh = github();
      breakBaseline(gh);
      const report = renderFeature(h, "queue", gh, "now");
      assert.ok(report.ids > 0, `${name}: the proposed documents are still indexed`);
      assert.match(read(join(report.dir, "site/index.html")), note, name);
      const runs = JSON.parse(read(join(report.dir, "assessments.json")));
      assert.deepEqual(runs.map((r: { freshness: string }) => r.freshness), imported ? [freshness] : [], name);
    }
  }
});

test("a renamed spec uses the old path at the baseline, including when a file is selected explicitly", () => {
  for (const explicit of [false, true]) {
    const gh = github();
    gh.pullFiles = () => [{ path: "tdds/renamed.md", status: "renamed", previousPath: "tdds/queue.md" }];
    gh.file = (_owner, _repo, ref, path) => {
      if (ref === SPEC_SHA && path === "tdds/queue.md") return DOC;
      if (ref === PROPOSED && path === "tdds/renamed.md") return DOC.replace("201", "200");
      return null;
    };
    const yaml = explicit ? YAML.replace("tdd: https://", "tdd:\n  link: https://").replace("/pull/2\n", "/pull/2\n  file: tdds/renamed.md\n") : YAML;
    const f = buildFeature(parseFeature(yaml, "queue.yml"), "queue", gh);
    const snapshots = featureSnapshots(f, gh);
    assert.deepEqual(snapshots.map((s) => [s.purpose, s.location, s.revision]), [
      ["proposed", "acme/docs/tdds/renamed.md", PROPOSED], ["baseline", LOCATION, SPEC_SHA],
    ]);
    assert.equal(assessFreshness([stored()], f, snapshots)[0]?.freshness, "current");
  }
});

test("a review of a spec that was renamed or dropped since is outdated, not unverified", () => {
  const MERGED = "e".repeat(40);
  for (const explicit of [false, true]) {
    const gh = github();
    const pull = gh.pull;
    gh.pull = (ref) => ({ ...pull(ref), ...(ref.repo === "docs" ? { state: "merged" as const } : {}) });
    gh.pullFiles = () => [{ path: "tdds/renamed.md", status: "renamed", previousPath: "tdds/queue.md" }];
    gh.commit = () => MERGED;
    gh.file = (_owner, _repo, ref, path) => ref === MERGED && path === "tdds/renamed.md" ? DOC : null;
    const yaml = explicit ? YAML.replace("tdd: https://", "tdd:\n  link: https://").replace("/pull/2\n", "/pull/2\n  file: tdds/renamed.md\n") : YAML;
    const f = buildFeature(parseFeature(yaml, "queue.yml"), "queue", gh);
    const [run] = assessFreshness([stored()], f, featureSnapshots(f, gh));
    assert.equal(run!.freshness, "outdated", `explicit file: ${explicit}`);
    // A merged PR linked with file: is not asked for its file list, so the rename is unknown.
    assert.match(run!.reasons.join("\n"), explicit
      ? /tdds\/queue\.md: no longer a baseline spec of this feature/
      : /tdds\/queue\.md: renamed to acme\/docs\/tdds\/renamed\.md/);
  }
  // The docs PR now carries a different spec: the reviewed one left the feature.
  const gh = github();
  gh.pullFiles = () => [{ path: "tdds/other.md", status: "modified" }];
  const f = buildFeature(parseFeature(YAML, "queue.yml"), "queue", gh);
  const [dropped] = assessFreshness([stored()], f, featureSnapshots(f, gh));
  assert.equal(dropped!.freshness, "outdated");
  assert.match(dropped!.reasons.join("\n"), /tdds\/queue\.md: no longer a baseline spec of this feature/);
});

test("sources Tails cannot read stay unverified rather than outdated", () => {
  const f = feature();
  const snapshots = featureSnapshots(f, github());
  // The baseline could not be read at all, so a missing source proves nothing.
  assert.equal(assessFreshness([stored()], f, null)[0]!.freshness, "unverified");
  const a = assessment();
  for (const location of ["acme/elsewhere/specs/extra.md", "https://linear.app/acme/document/queue-notes"]) {
    const [run] = assessFreshness([stored({ ...a, sources: [...a.sources, { key: "extra", kind: "prd", location, revision: "2026-11-01T00:00:00Z", purpose: "baseline" }] })], f, snapshots);
    assert.equal(run!.freshness, "unverified", location);
    assert.match(run!.reasons.join("\n"), /current revision is unavailable/, location);
  }
});

test("assessment storage refuses directory symlinks", () => {
  const h = home();
  const outside = tmp();
  mkdirSync(join(h, "assessments"));
  symlinkSync(outside, join(h, "assessments/queue"));
  assert.throws(() => readAssessments(h, "queue"), /must not be symbolic links/);
});

test("unreadable stored assessments remain visible without hiding valid reviews", () => {
  const h = home();
  const file = join(tmp(), "result.json");
  writeFileSync(file, JSON.stringify(assessment()));
  importAssessment(h, "queue", file);
  const invalid = ["{invalid JSON", JSON.stringify({ ...assessment(), schema: "tails.verdict/999" })];
  const files = invalid.map((text, i) => {
    const path = join(h, "assessments/queue", `${String(i).repeat(64)}.json`);
    writeFileSync(path, text);
    return path;
  });
  const loaded = readAssessments(h, "queue");
  assert.equal(loaded.assessments.length, 1);
  assert.equal(loaded.unreadable.length, 2);
  const report = renderFeature(h, "queue", github(), "now");
  const html = read(join(report.dir, "site/conformance.html"));
  assert.match(html, /2 unreadable assessments/);
  assert.match(html, /src\/queue.ts:8/);
  assert.match(read(join(report.dir, "site/index.html")), /2 stored assessments could not be read/);
  assert.equal(JSON.parse(read(join(report.dir, "assessment-errors.json"))).length, 2);
  assert.deepEqual(files.map(read), invalid, "the original files are retained");
  symlinkSync(file, join(h, "assessments/queue", `${"f".repeat(64)}.json`));
  assert.throws(() => readAssessments(h, "queue"), /must not be symbolic links/, "symlink errors are not swallowed as invalid assessments");
});

test("the conformance breakdown uses the same baseline before and after the first import", () => {
  const h = home();
  const gh = github();
  gh.file = (_owner, _repo, ref) => ref === PROPOSED ? DOC.replace("WL-01", "WL-02").replace("201", "200") : DOC;
  const breakdown = () => read(join(renderFeature(h, "queue", gh, "now").dir, "site/conformance.html")).match(/<tbody>(.*?)<\/tbody>/s)![1]!;
  const before = breakdown();
  assert.match(before, /WL-01/);
  assert.doesNotMatch(before, /WL-02|Join returns 200/);
  const file = join(tmp(), "result.json");
  writeFileSync(file, JSON.stringify(assessment()));
  importAssessment(h, "queue", file);
  const after = breakdown();
  assert.match(after, /WL-01/);
  assert.doesNotMatch(after, /WL-02|Join returns 200/);

  const newHome = home();
  gh.file = (_owner, _repo, ref) => ref === PROPOSED ? DOC : null;
  const html = read(join(renderFeature(newHome, "queue", gh, "now").dir, "site/conformance.html"));
  assert.match(html, /<tbody><\/tbody>/);
  assert.match(html, /Proposed specifications remain available under Documents/);
});

test("the import command accepts structured results and rejects unrelated flags", async () => {
  const h = home();
  const file = join(tmp(), "result.json");
  writeFileSync(file, JSON.stringify(assessment()));
  assert.equal(await main(["feature", "import", "queue", "--home", h, "--result", file]), 0);
  assert.equal(readAssessments(h, "queue").assessments.length, 1);
  assert.throws(() => main(["feature", "import", "queue", "--result", file, "--pr", "https://github.com/acme/api/pull/9"]), /--pr is not supported/);
  assert.throws(() => main(["feature", "prepare", "queue", "--no-serve"]), /--no-serve is not supported/);
});

test("malformed specs do not hide an imported assessment's spec defects", () => {
  const h = home();
  const file = join(tmp(), "result.json");
  writeFileSync(file, JSON.stringify({ ...assessment(), overall: "cannot_check", results: [], not_checked: [{ source: "TDD", reason: "Duplicate WL-01 definitions." }] }));
  importAssessment(h, "queue", file);
  const gh = github();
  gh.file = () => DOC + "\n- **WL-01** A contradictory contract.\n";
  const report = renderFeature(h, "queue", gh, "now");
  assert.match(read(join(report.dir, "site/index.html")), /Spec indexing unavailable/);
  assert.match(read(join(report.dir, "site/conformance.html")), /Cannot check/);
});

test("closed unmerged documentation heads never become the conformance baseline", () => {
  for (const hasBaseline of [true, false]) {
    const gh = github();
    const pull = gh.pull;
    gh.pull = (ref) => ({ ...pull(ref), state: ref.repo === "docs" ? "closed" : "open" });
    gh.file = (_owner, _repo, ref) => ref === PROPOSED ? DOC.replace("201", "200") : hasBaseline ? DOC : null;
    const f = buildFeature(parseFeature(YAML, "queue.yml"), "queue", gh);
    const sources = featureSnapshots(f, gh);
    assert.equal(sources.find((s) => s.revision === PROPOSED)?.purpose, "proposed");
    assert.deepEqual(sources.filter((s) => s.purpose === "baseline").map((s) => s.revision), hasBaseline ? [SPEC_SHA] : []);
    // Without a baseline copy, the reviewed file is gone from a base branch Tails could read.
    assert.equal(assessFreshness([stored()], f, sources)[0]!.freshness, hasBaseline ? "current" : "outdated");
  }
});
