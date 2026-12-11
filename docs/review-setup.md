# Spec: Markdown review setup for Tails — V1

Status: accepted direction, delivered in follow-up pull requests after [PR #5](https://github.com/jpboliv/tails/pull/5), which shipped the structured conformance assessments and the three regression fixes below. The rest of this setup is tracked in [#9](https://github.com/jpboliv/tails/issues/9) and [#11](https://github.com/jpboliv/tails/issues/11); product questions are still open, so details may change.

## What a team should be able to do

Review an implementation against the Markdown the team already uses. A first-time user can start with the bundled review skills. A maintainer can add one project rule, replace a whole review method, or bring a separately named skill. Tails prepares the inputs and records the result; the user's agent performs the review.

The simplest acceptance case is a repository with one Markdown file containing a paragraph about expected behavior. There is no PRD, TDD, ticket, requirement ID, or Tails-specific heading. A reviewer can cite that paragraph, explain a discrepancy, and save the review. The author does not need to restructure the file to make it reviewable.

## Where files live and how they are read

| Location | Who chooses it | How Tails uses it |
| --- | --- | --- |
| `design/retries.md` in the team's repository | Team; any Markdown path works | A saved feature explicitly links this file. Tails reads it at a recorded Git revision. `design/` is an example, not a discovery rule. |
| `$TAILS_HOME/retries.yml` | Feature owner | Names the feature, its Markdown inputs and implementation PRs. The default home is `~/tails-documentation`. |
| `.tails.yml` in the code repository | Team; optional | Selects a skill when the project wants an explicit local file or a skill from a pinned Git checkout. |
| `.tails/skills/<name>/SKILL.md` | Team; optional | Replaces the review method for that name. Supporting files resolve relative to the selected skill, not the current shell directory. |
| `.tails/skills/<name>/rules/*.md` | Team; optional | Adds instructions to the selected skill in filename order. A rules-only folder keeps the default skill and receives updates to it. |
| Task directory selected by `--out` | Person preparing the review | Receives `prompt.md`, the selected skill, and its source record. A feature handoff also includes the PR and document revisions in `context.json`. The agent writes its report here. |
| `$TAILS_HOME/assessments/<feature>/` and `$TAILS_HOME/reports/<feature>/` | Tails | Keeps imported reviews in the first directory. Refreshing the report rebuilds the second directory without changing the imported reviews. |

Proposed plain feature file, using the roadmap's `sources.<stage-id>` convention:

```yaml
name: Retries
sources:
  spec:
    - https://github.com/acme/service/blob/main/design/retries.md
    - https://github.com/acme/service/blob/main/notes/timeouts.md
implementation:
  - https://github.com/acme/service/pull/42
```

Read the listed documents in order, preserving each path and revision. Order is for presentation: if two documents disagree, surface the conflict rather than silently letting the last one win. A missing declared source must be identified. For a documentation PR, distinguish the accepted base from the proposal; a rename uses the old path on the base, and a newly added document has no accepted version yet. Existing feature files using `prd`, `tdd` and `tests` keep their current interpretation and checks.

## How to choose a review method

For each skill name, select **one** method: explicit `.tails.yml` selection first, then the project's `SKILL.md`, then the bundled skill when one exists. A broken explicit selection is an error. Add that project's rule files to the selected method; project rules take precedence on review criteria. Record the selected skill and rules, their order, and content digests in the handoff so the reviewer can see what applied. For a PR review, take the project's review policy from the base revision, so the change under review cannot silently rewrite its own criteria.

For example, a Go team can keep the bundled `pr-review` skill and commit just `.tails/skills/pr-review/rules/go.md`:

> When a change introduces a goroutine, identify who stops it. For concurrent code, run `go test -race ./...` and record the result. If you cannot run it, say so.

To replace the method entirely, put the team's instructions in `.tails/skills/pr-review/SKILL.md`, or select an existing file:

```yaml
# .tails.yml
skills:
  pr-review: engineering/reviews/code-review.md
```

No Go logic belongs in Tails. `spec-review`, `pr-review` and `conformance` are useful defaults. A new named skill, such as `api-compatibility`, can use the same lookup and prepare a Markdown review without changing the CLI.

## From setup to a result

The setup guide must demonstrate both flows with a disposable example checkout. For a standalone code review, from the code repository at the review base:

```sh
tails skills list --repo .
tails skills show pr-review --repo .
tails skills prepare pr-review --repo . \
  --task "Review https://github.com/acme/service/pull/42" \
  --out "$HOME/tails-documentation/tasks/retries-code-review"
```

For a saved feature, the proposed Markdown-only flow is:

```sh
export TAILS_HOME="$HOME/tails-documentation"
tails feature prepare retries --repo . --out "$TAILS_HOME/tasks/retries-42"
# Give the generated prompt.md to the agent. It writes report.md in that folder.
tails feature import retries --report "$TAILS_HOME/tasks/retries-42/report.md"
tails feature retries --no-serve
```

A Markdown-only import uses the prepared context to identify the feature, implementation PR, reviewed revisions and skill. A loose report with no such context must not be attributed to a PR by guessing. Preserve the author's conclusions verbatim. Show the review and its freshness without inventing a requirement verdict, percentage or missing-ID defect. A skill that explicitly produces structured outcomes can still use `--result` and the matching versioned contract. Its definitions of a decision or a defect apply only to that contract.

## Merge criteria

- **Default:** Prepare and import a review of the plain feature above with no `.tails.yml`, project skill, IDs or ticket. Both source documents and their revisions appear in the handoff; the resulting narrative is readable after refresh.
- **Customization:** With only `rules/go.md`, the handoff contains the bundled method and the Go instruction exactly once. Replacing the method selects the replacement while retaining project rules. An edit to the rule in the proposed PR does not change the policy used to review that PR.
- **Independent skill:** A fourth named skill prepares a Markdown result without requiring Deemaze fields. The existing structured assessment example still validates, imports and renders, and existing classic features still work.
- **Three regressions from the PR review:** Ticket-based scope with an unavailable ticket never contributes current positive evidence, even if the ticket is missing from `sources`. Renumbering a record and its `_Verify` marker still triggers the stable-ID blocker. A proposed document rename still supplies the accepted text and path.
- **Repository README (`README.md`):** A new user can follow the quick start from installation through reviewing one Markdown spec with a bundled skill and opening the result. Explain where the spec stays, where Tails writes the review, and where to add a project rule. Present the PRD/TDD/test-case walkthrough as an optional example. Link directly to the customization instructions in `cli/README.md`.
- **CLI guide (`cli/README.md`):** Document the feature file, skill lookup order, rules-only and full-replacement examples, and the difference between Markdown reports and structured assessments.
- **Verification:** Exercise the README quick start and the CLI guide examples through the installed CLI, with deterministic GitHub fixtures for PR reads. Run `npm test`, `npm run test:browser` and `npm run test:package` from `cli/`.

This scope covers Markdown setup and review handoffs. It does not require Tails to execute agents, understand every language, infer requirements from arbitrary prose, implement every roadmap preset, or read other file formats.
