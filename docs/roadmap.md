# Tails roadmap: adaptable workflows, a change map and optional model checks

Status: proposal, December 2026. Claude (Opus 5.5) and Astra (GPT-6.2-Astra, maximum reasoning)
wrote it after four rounds of discussion. Code references point at commit `d92d7f6`.

Tracking issue: [#6](https://github.com/jpboliv/tails/issues/6), with one sub-issue per phase.

## The product in one sentence

Tails keeps people oriented while agents change a repository: what was planned, what changed, and
what needs a human look.

Every phase serves one question: **"What changed since I last looked, and which plan item explains
it?"**

## What we found

### 1. The Deemaze coupling is in the document model, not in the review skill

The bundled `pr-review` skill is a neutral 22-line method (`cli/skills/pr-review/SKILL.md`). The
Deemaze skill has 361 lines and depends on `code-conventions`. Tails does not copy it. The coupling
is structural:

- Document kinds are fixed to `prd`, `tdd` and `tcs` (`cli/src/model.ts:8`, `cli/src/config.ts:91`,
  `cli/src/repo.ts:121`).
- ID families and the citation pattern are module constants (`cli/src/families.ts:29-132`).
- The reader view folds the markers of the deemaze-skills TDD template: `_Verify (IDs):_`,
  `_Free:_`, `**Blocked (…):**` and "How to read the contracts" (`cli/src/reader.ts:23-32`).
  `FR-n.m` IDs and "Not doing" lists come from the `requirements-analysis` skill.
- Drift rules DR-1, DR-2, DR-3, DR-5 and DR-6 assume PRD, then TDD, then test cases
  (`cli/src/drift.ts:284`). Only DR-4, the dangling-citation check, also works on a single
  document (`cli/src/drift.ts:219`).
- Skills are a closed list of three roles (`cli/src/config.ts:5`), and each role fixes its result
  format (`cli/src/skills.ts:12-16`). A project skill replaces the bundled one completely
  (`cli/src/skills.ts:155`). To change one rule, you copy the whole skill.
- `tails feature` ignores repository settings and always uses the defaults
  (`cli/src/feature-cli.ts:55-56`). A workflow choice must therefore also live in the feature file.
- The guide presents the Deemaze process as the process (`cli/README.md:14-29`).

### 2. Spec-driven development has standard formats, and the frameworks check themselves

GitHub Spec Kit (about 150,000 stars), OpenSpec (about 75,000) and Kiro lead the field. Each one
checks code against the spec with the agent that wrote the code: Spec Kit has "converge", OpenSpec
has "verify". Spec Kit's documentation names "silent divergence" as the main risk.

Independent tools exist. Typed Graph (`tg`, MIT) reads Spec Kit, OpenSpec, Kiro, BMAD and ADR files.
Code and tests point at requirements with comments such as
`// @tg: implements:: [[speckit:checkout#FR-001]]`, and `tg trace --gaps --strict` fails CI on
gaps. It traces the current state of annotated code. We found no tool that follows changes over
time against the plan, without annotations: "What changed since I last looked, and which plan item
explains it?" Typed Graph's reader rules are a good reference for Tails' presets. For example, it
reads Spec Kit's `specs/` folder only when `.specify/` exists.

Spec Kit fits the Tails ID model almost directly:

- requirements are bullets with bold IDs, such as `**FR-001**`
- success criteria use `**SC-001**`
- open points use `[NEEDS CLARIFICATION: …]`. This plays the role of Tails' **Blocked**
  highlight, but it needs its own matcher.
- tasks look like `- [ ] T014 [US1] Implement the service in src/services/x.py`

Many tasks name the files that they will change, but not all of them: the template's
`T016 Add validation and error handling` names no file. A path match shows that a change touches a
file a task names. It does not prove that the change does the task. Even so, it is evidence that
exists before the first commit.

OpenSpec has no IDs. A heading identifies each requirement. A change uses the delta sections that
apply to it: ADDED, MODIFIED, REMOVED or RENAMED. It needs more model work, so it comes later.

### 3. Change maps are a crowded field

Graphide, Agent Monitor, intent-graph (`ig diff <base>`), ProvenMap, Tolmap, AgentCity and Mindwalk
already draw repositories and agent changes as maps. They extract symbols, calls and imports well.
Some keep their own plan model: ProvenMap tracks work items, and intent-graph tracks an intended
architecture. We found none that reads the spec files a team already writes and joins them to
changes over time. Tails keeps the code side simple. It spends its effort on two things: joining
changes to plan items, and tracking what a person has already seen.

### 4. The Decisions API can route attention, but it cannot find vulnerabilities

OpenAI's Decisions API (`POST /v1/decisions`, model `gpt-6-luna`) became generally available on
22 October 2026. It answers typed questions with a probability, a choice or a score, and returns no
prose. Input costs $0.10 per million tokens. The API credits included with eligible ChatGPT Pro and
Business plans cover it. Azure and the Vercel AI Gateway accept the same request shape. The gateway
also serves TypeSafe's Jev.

These models cannot explain or locate a flaw. Text in the content that they judge can also steer
them. In Datadog's tests, a counterfeit policy in the judged input dropped Jev's prompt-injection
recall from 83% to under 4%. Code that an agent wrote is untrusted input. The useful pattern is the
one reported for Jev in code review: ask "could this change affect security?", and send the change
to a deeper review when the answer is yes.

Thus, a model can **add** attention to a change. It can never remove attention.

## Principles for every phase

- **Local first.** Maps and checks work offline, without an account or a key. Reading linked GitHub
  pull requests still needs network access. Model features are opt-in.
- **Keep the install free of runtime dependencies.** `cli/package.json` has none today. Every phase
  here is planned without one: the map pages use plain JavaScript and SVG or canvas, like today's
  report. Adding a dependency is a separate decision.
- **New state lives in Tails home** (`~/tails-documentation` or `TAILS_HOME`), never in the
  project. This covers checkpoints, frames, caches and the map pages, unless `--out` names another
  folder. Today's commands differ: `index`, `drift`, `site`, `report`, `review` and
  `skills prepare` write to the current folder unless `--out` says otherwise, and `skills init`
  writes into the project on purpose (`cli/src/cli.ts:161-200`, `cli/src/skills.ts:202`).
- **Versioned JSON next to every page.** Each new output gets a JSON Schema in `cli/schemas/`.
  Fixtures validate against it.
- **Deterministic by default.** A model answer is labelled as one. It records its model and rubric
  version, and it never changes an exit code.
- **Evidence grades stay visible.** "Linked", "suggested" and "unlinked" stay separate, from the
  data file to the page.

## Phases

Estimates are engineering days for one engineer. Work in the same phase can ship separately.

| Phase | Work | Estimate | Exit criteria in short |
| --- | --- | --- | --- |
| 0 | Plan-link evidence study (spike) | 2–3 days | Asserted links are 90% correct and cover 50% of task-related changes |
| 1A | Commit map with layout changes | 4–6 days | Works offline on a code-only repository; two clicks reach a hunk |
| 1B | Open skills, project rules, neutral guides | 3–4 days | A fourth skill works; a rules-only override receives upstream edits |
| 2 | Live map with checkpoints | 6–9 days | Same-size edits give separate frames; restart restores "seen"; security tests pass |
| 3 | Workflow presets: `classic`, `plain`, `spec-kit` | 9–13 days | Classic output does not change; a Spec Kit feature renders |
| 4A | Plan links | 5–8 days | A live edit reaches its task line; an ambiguous reference stays unresolved |
| 4B | Classifier pilot (experimental) | 3–5 days, plus about 6 hours of labelling | 10 points more recall than path rules at equal alert volume |
| 5 | Import changes for TypeScript and JavaScript | 5–8 days | An added import shows its edge; a body-only edit shows no edge change |

The total is 37–56 engineering days. Phase 0 runs during phases 1 and 2. Phases 1A and 1B can start
now.

### Phase 0: Plan-link evidence study (spike)

The plan join is what sets Tails apart. It works only if ordinary agent work leaves evidence that
connects a change to a plan item. This study tests that before phases 3 and 4A take that evidence
for granted.

- Replay five recent agent sessions from three repositories. Use only the evidence that existed at
  the time: commit messages, PR descriptions, branch names, file paths named in the plan, and pull
  request links in feature files.
- Reviewers independently name the intended task for each change.
- Start with the most recent completed agent session, whether or not its commits mention a task.

**Gate:** at least 90% of asserted links are correct, and they cover at least 50% of the changes
that reviewers link to a task. If coverage is lower, test one optional active-task marker
(`tails mark --task T014`, called from an agent hook or a skill) before building more adapters.

### Phase 1A: Commit map with layout changes

`tails map [--repo <path>] [--ref <ref>] [--limit 30] [--out <dir>] [--no-open] [--no-serve]`

- A new Git reader reads first-parent history: parents, trees and diffs. The map does not use the
  spec loader, so it works on a repository without specs. It never needs a preset.
- The page shows a commit timeline next to a stable directory tree. Select a commit to highlight its
  changed paths and line counts. Select a file to open its diff with line anchors. Removed lines
  link to the parent revision. A rename keeps both paths. A binary change shows as metadata.
- **Layout lens:** select two points on the timeline. Tails highlights the files and directories
  that were added or removed between them. Move along the timeline to watch the layout grow.
- `map.json` (`tails.map/1`) holds stable snapshot and change IDs, which later phases extend.
- The map reuses the HTML shell, the source-line view and the loopback server.

**Exit criteria:**

- The map runs offline on a repository with code and no specs.
- Fixtures for a root commit, a merge, a rename, a deletion, a binary file and a shallow history
  match Git, or they name the history that is missing.
- From the first view, two clicks reach a changed hunk (browser test). Example: at `d92d7f6`, the
  one CSS line in `cli/src/html.ts`.
- With 30 commits on a pinned fixture of 50,000 files and 20,000 commits, the p95 time from a cold
  start to a usable tree is less than 3 seconds. "Usable" means that the tree has rendered and
  accepts a click; the page records this moment as the browser performance mark `tails:tree-ready`.
  The benchmark records the reference machine that it ran on. The tree limits the visible nodes
  and loads hunks on demand.

### Phase 1B: Open skills, project rules and neutral guides

- Skills become a registry keyed by a validated name. The lookup order stays the same:
  `.tails.yml`, then `.tails/skills/<name>/SKILL.md`, then the bundled skill.
  `tails skills init <new-name>` writes a neutral template.
- Each skill declares its output contract. A new skill defaults to Markdown. `spec-review`,
  `pr-review` and `conformance` keep their current formats.
- **Project rules:** put Markdown files in `.tails/skills/<name>/rules/`.
  - Tails adds them to the handoff in path order, under "Project rules".
  - Project rules override the skill's assessment criteria. The output contract still decides the
    result file.
  - `source.json` records the path and SHA-256 digest of each rules file.
  - A folder that holds only `rules/` keeps the bundled or configured skill, so the skill's
    upstream improvements still arrive.
  - For a PR review, Tails reads `.tails.yml`, the selected project skill and its rules from the
    review base. A PR cannot replace or weaken the skill and rules that review it.
- Rewrite both READMEs. Lead with project-defined workflows. Present PRD, TDD and test cases as one
  example: the `classic` format.
- This phase adds no marketplace and no rule language.

**Exit criteria:**

- You can initialize, list, override and prepare a fourth skill. Its prompt and result file fit
  its task.
- A rules-only override receives an edit to the upstream skill.
- The three existing result contracts and the package checks pass.

### Phase 2: Live map with checkpoints

`tails map --live`, `tails seen <frame-or-commit>`, `tails mark --label <text>`

**Watching changes:**

- About once a second, Tails runs
  `git --no-optional-locks status --porcelain=v2 -z --untracked-files=all`. The command does not
  take the index lock that an agent needs. When a scan takes longer than the interval, Tails polls
  less often.
- Tails groups edits into settled frames. Content digests are part of a frame's identity, because
  two edits can leave the same status and line counts. Tails captures untracked file contents,
  keeps staged and unstaged changes apart, and starts a new segment when `HEAD` moves.

**Seen and mark:**

- **Seen** is the human checkpoint. The page acknowledges the frame on the screen, even when a newer
  frame arrives while you read. Heat means the net change since your last "seen".
- **Mark** adds a boundary to the timeline, such as the end of an agent turn. A mark never moves the
  checkpoint. Agent hooks can call it freely, for example a Claude Code Stop hook or the Codex
  `notify` command.

**Storage:**

- Tails keeps a private content-addressed store in Tails home, keyed by repository and worktree.
  The cap is 500 MiB per repository, including metadata, across all of its worktrees.
- By default, marks keep only metadata. Tails evicts unpinned content first. If checkpoints alone
  fill the cap, Tails pauses storage and says so.
- Binary and oversized hunks are marked unavailable.
- `tails map --forget` removes the store of one repository after you confirm. `--yes` skips the
  question in scripts.
- The guide states that Tails home holds copies of source code.

**Server security:**

The live server streams repository content, so a loopback address alone is not enough. Another web
page in the same browser could send requests to it.

- The first page is a shell with no data.
- The server accepts only the exact loopback host and port in the `Host` header. It rejects
  requests from a foreign `Origin` and sends no CORS headers.
- A token for each session travels in the URL fragment, and the page removes it from the address
  when it loads. Every content request and the event stream send the token as a bearer header. The
  event stream therefore uses `fetch`, not `EventSource`.
- The server returns only files from the frame manifest, as escaped text. It never serves `.git`,
  ignored files or symlink targets.

`tails.frames/1` holds the frames. Checkpoints stay local by default.

**Exit criteria:**

- Two edits with the same line counts, made more than one settling interval apart, produce
  separate frames.
- Untracked files appear.
- After a restart, the seen diff is restored.
- A turn mark leaves the checkpoint in place.
- The server refuses requests with a wrong `Host` or a foreign `Origin` (tests). It refuses
  requests without a token, except for the data-free shell page, which must load without one.
- On the pinned fixture, idle CPU use stays below 5% of one core over five minutes. After a burst of
  edits to 40 files, the p95 time from the last edit to a visible frame is less than 2 seconds.

### Phase 3: Workflow presets

Indexing, checks, the reader view, the ledger and the site take a preset as input, not module
constants. A preset holds the document kinds, ID families, citation pattern, fold markers, rules
and trace states. Presets are TypeScript code, not user YAML.

- **`classic`:** today's PRD, TDD and test-case IDs, folds, DR-1 to DR-6 and coverage pages.
- **`plain`:** the team's stages, documents, links, revisions and the available evidence. The
  overview says "No automated checks configured".
- **`spec-kit`:**
  - Reads `specs/NNN-feature/{spec,plan,tasks}.md`.
  - Indexes `FR-001` requirements, `SC-001` criteria and user stories.
  - Indexes `T001` tasks with their checkbox state, `[US1]` and "depends on" references, and the
    file paths that tasks name.
  - Highlights `[NEEDS CLARIFICATION: …]` like **Blocked**.
  - Its first checks are duplicate IDs and dangling explicit references.
  - IDs are scoped by repository and feature, so `T001` can exist in two features.

**Workflow file:** a versioned workflow selects the preset and maps ordered stages to sources. A
stage has an ID, a label, the source types it accepts (Markdown, change or link) and optional
skills.

- Repository commands read the workflow from `.tails.yml` at the selected revision.
- A saved feature names its workflow in the feature file and lists its inputs under
  `sources.<stage-id>`. `tails feature new` accepts `--source <stage>=<value>`.
- The old `prd`, `tdd` and `tests` keys still mean `classic`.

**Preset choice for `tails report`:**

1. An explicit workflow wins.
2. Otherwise, legacy spec settings select `classic`.
3. Otherwise, Tails selects `classic` when it finds classic documents.
4. A repository without any of these gets `plain`, with "No plan configured".

A declared input that is missing is still an input error, and `--strict` CI keeps failing on it.
With `--strict`, and always in `tails review`, Tails does not fall back to `plain` (step 4). If no
workflow is declared and no classic documents are found, the command stops with an input error
(exit code 2), as `tails report` does today. Deleting the last spec therefore cannot turn CI green.

New document kinds need `tails.index/2`. `tails.index/1` stays for `classic`.

**Exit criteria:**

- On every existing fixture, `classic` output has the same findings, fingerprints, coverage and
  exit codes.
- A feature that only has pull requests renders with `plain`.
- Two Spec Kit features with the same task IDs resolve separately.
- Existing feature files still parse.

### Phase 4A: Plan links

Tails joins changes (commits, live frames and pull requests) to plan items. It writes them to
`tails.links/1`. Each link records the change, the plan item, the plan revision, the evidence
source, the grade and the scope.

**Evidence, strongest first:**

1. A feature file names an implementation pull request: the pull request links to the feature.
2. A commit message contains a scoped task ID: the commit links to the task.
3. A Spec Kit task names the edited path: the page says "touches a file named in T012". This
   shows overlap, not that the change does the task. It works before the first commit.
4. A branch name matches: this gives a suggestion only.

Phase 0 can add an active-task marker to this list.

**Words on the page:** "Linked", "Suggested", "Unlinked change" and "No linked change in this
range". The page uses "Out of scope" only for a declared boundary or a reviewer's decision.

Tails saves a snapshot of imported pull request evidence, so a replay works offline.

**Exit criteria:**

- A live edit to a file that a task names reaches the line of that task.
- An ambiguous reference stays unresolved.
- A pull request linked at feature level keeps feature scope.
- An offline replay reproduces these three results.

### Phase 4B: Classifier pilot (experimental)

**The command:**

- `tails triage --commit <sha>` runs only when you call it. The key comes from the environment.
- `--preview` shows exactly what Tails will send and its token count.
- The diff has a size limit. The instructions go only in `questions[]`, and the diff goes only in
  `input`.
- One client works with every provider that accepts the request shape. You set the base URL, the
  model and the key. This covers OpenAI (`gpt-6-luna`), Azure and the Vercel AI Gateway (for Jev).

**One narrow rubric first:**

- Tails asks one `predicate` question: "Does this change alter who can read or modify stored
  data?" The API returns the probability that the answer is yes.
- When the probability reaches the threshold, Tails suggests "Consider an access-control review"
  and links the diff. The pilot sets the threshold (see the gate below).
- Existing review requirements always apply.

**The result:**

- `tails.triage/1` records the commit, model, rubric version, input digest and answer.
- A refusal, a truncated input or a provider failure gives "unassessed" with the reason.
- Triage never lowers attention and never changes an exit code.

**Labels and comparison:**

- `tails triage label` shows 150 historical commits, sampled across your repositories and over
  time. For each, it asks: "Would you request specialist review under this rubric?" You answer yes,
  no or insufficient context.
- The labelling page hides model suggestions. A second person labels 20% of the commits. The later
  commits are held out for evaluation.
- Public commits that fix CVEs form a separate challenge set.
- Path rules, OpenAI Decisions and Jev run on the same frozen inputs.

**Gate:** on the held-out commits, set the threshold so that the model flags as many commits as the
path rules do. At that equal alert volume, recall must be at least 10 percentage points higher than
with path rules. The 95% paired bootstrap confidence interval of the recall difference must also
exclude zero. The report lists abstentions. If the pilot misses the gate, triage stays experimental.

Cost is not a constraint: 150 commits at about 4,000 tokens each cost about $0.06.

Live frames stay local during the pilot. Classifying one frozen frame on request comes later, after
its own evaluation.

### Phase 5: Import changes for TypeScript and JavaScript

- One import extractor for TypeScript and JavaScript, with no dependencies.
- It compares the resolved static imports of a commit and its parent.
- Edges are grouped by package or directory. Select an added or removed edge to open the import
  line that proves it.
- Unresolved imports are labelled.

**Exit criteria:**

- Adding or removing a resolved import between packages shows the correct edge and source line.
- A change only inside a function body produces no edge changes.

## Not in this roadmap

- OpenSpec and Kiro presets
- User-written preset or grammar files, and executable plugins
- Running agents from Tails, a skill marketplace and a rule language
- More classifier uses before the pilot passes its gate. Candidates: link suggestions as a choice
  over task IDs, a second check for DR-2, choosing which skills to run, and live frames.
- Import extractors for other languages
- Animation on every keystroke, and dependency graphs of a whole repository

## Open decisions

The tracking issue lists these decisions as a checklist.

1. **When does the architecture view arrive?** Plan links (4A) come before import edges (5),
   because joining changes over time to the plan is Tails' distinct angle, and the map tools
   already draw imports well. Phase 1 already shows the layout grow. For structural dependencies
   sooner, swap 4A and 5.
2. **What does the README promise?** Today it says that Tails "does not call an AI model". The new
   wording: "Local maps and checks work offline. Reading linked GitHub PRs requires network
   access." When triage ships, add: "Triage runs only when you call it, and sends only the input
   that its preview shows, with your own key."
3. **How do the guides mention Deemaze?** Option 1: name the format `classic` and say that the
   deemaze-skills templates produce it (Astra's proposal). Option 2: leave Deemaze out.
4. **Phase 0:** which five recent agent sessions, from which three repositories?
5. **Phase 4B:** the pilot needs about six hours of labelling by the maintainer. Which repositories
   should the sample use?

## How we got here

1. **Independent positions.** Claude and Astra each read the code and wrote a position without
   seeing the other's.
2. **Challenge.** Claude added the prior art and the spec-driven-development market, and questioned
   six points. Astra agreed to:
   - a live mode for the working tree
   - human checkpoints
   - plan links before import edges
   - a Spec Kit preset
   - additive project rules

   Astra also made each point more precise: no index lock, "seen" on the displayed frame, evidence
   grades, rules read from the review base, and a labelled pilot with a statistical gate.
3. **Red team.** Claude identified seven gaps: server security, storage, performance budgets, the
   README promise, the layout lens, defaults and schemas. Astra amended or confirmed each one. Astra
   also named the biggest risk: real agent work may leave too few trustworthy plan links. Phase 0
   tests that risk first.
4. **Final check.** Astra read this document against the code at `d92d7f6` and the sources. It
   found ten defects, all fixed here. Among them: Typed Graph already traces spec files to annotated
   code; Spec Kit tasks do not always name files; and a PR could otherwise swap the skill that
   reviews it.
