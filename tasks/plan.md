# Implementation plan: Markdown review setup

Source: [approved setup spec](../docs/review-setup.md). [PR #5](https://github.com/jpboliv/tails/pull/5) delivered the classic structured assessment workflow and step 1. Steps 2–5 follow in separate pull requests that add the plain Markdown workflow alongside it.

## Order and checks

1. **Correct the existing review results (PR #5).** Test a ticket-scoped assessment without a ticket snapshot; an ID renumber that also updates its verification note; and a renamed spec with implicit and explicit file selection. These fixes are independent of the new CLI. Completed in `3fa887e`, with follow-up hardening before PR #5 merged.
2. **Prepare a custom review ([#9](https://github.com/jpboliv/tails/issues/9)).** Let the existing skill resolver select a validated project-defined name; keep bundled roles and their current output contracts. Prepare a fourth skill with Markdown output. Read sorted project rules from the same revision as the project skill selection and record their digests. Test the precedence of configured, project-local and bundled skills; a rules-only folder; a missing selected file; and base-versus-head policy. See the interface decision below.
3. **Prepare a plain feature (saved-feature subset of [#11](https://github.com/jpboliv/tails/issues/11)).** Parse ordered `sources.spec` entries and reuse the GitHub file/PR reader. Snapshot documents, including a rename's old path, without treating any as a TDD. Generate a handoff for a Markdown review using the selected skill. A fixture with two ID-free documents must resolve them in declaration order. Classic fixtures must produce the existing structured handoff. This does not complete the roadmap's broader preset work.
4. **Import and read the review (depends on step 3).** Read `report.md` and its sibling prepared context. Validate feature identity, linked PR, reviewed revisions and skill provenance before storing an immutable review. Reject an unbound report. Display the original text and freshness; only structured assessments participate in requirement counts. Test an identical retry, mismatched context, report regeneration and changed inputs.
5. **Publish the setup in both READMEs ([#9](https://github.com/jpboliv/tails/issues/9); depends on steps 2–4).** The root README walks through installation, a Markdown review, import and opening the result. The CLI guide gives the full skill lookup and override examples. Exercise the walkthrough against the packed CLI with a fixture GitHub response; run `npm test`, `npm run test:browser` and `npm run test:package` in `cli/`.

## Standalone PR review: identifying the base

`tails feature prepare` knows the linked implementation PR. It can obtain that PR's base commit and record it alongside the reviewed head. In contrast, `tails skills prepare pr-review` currently takes arbitrary text in `--task`; it need not contain a PR URL at all. The current directory might contain the proposed changes.

Proposed interface: accept `--pr <github-url>` on standalone PR handoffs. Resolve the base commit from GitHub, read project policy from that commit in the code checkout, and report a missing commit rather than silently using the working tree. Keep `--task` for the user's instructions. For an offline comparison, accept `--base <git-ref>` as the explicit policy revision. A free-form task on its own remains possible; identify it as a checkout-based task and do not claim a verified PR base. Do not infer a trusted revision by scanning task prose.

## Verification checkpoints

- After step 2, the installed CLI can prepare the same custom review with bundled defaults, extra rules or a replacement skill. Editing a rule on the PR head does not change a base-pinned handoff.
- After step 4, two end-to-end fixtures work side by side: a narrative review of arbitrary Markdown and a classic structured assessment. Refreshing a feature preserves both kinds of imported evidence.
- Before merge, verify the commands in both READMEs and run all checks on the final PR head. Use the existing GitHub issues linked above for roadmap tracking.
