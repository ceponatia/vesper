---
name: vesper-pr-review
description: Handle Vesper PR CI failures, review comments, review freshness, and authorized merges. Use after a push or when checking CI or closing review threads, including on merged PRs.
---

# Vesper PR review

Start by reading the PR's current state. Routine Vesper delivery includes an
eligible squash merge, branch cleanup, and local sync. Respect an explicit
draft, user hold, or stricter review or branch-protection requirement. Do not
assume a draft is ready or deploy as part of delivery.

Use the helpers from this skill directory:

| Need | Command |
| --- | --- |
| Wait for required CI | `wait-ci.sh <pr>` |
| Read failed CI logs | `ci-failure.sh <pr>` |
| Classify review state | `review-status.sh <pr>` |
| Read review threads | `threads.sh <pr> [--all]` |
| Reply and resolve | `reply-resolve.sh <pr> <id> --body "…"` |

Only `reply-resolve.sh` mutates GitHub. Use a skill-relative path such as
`.agents/skills/vesper-pr-review/wait-ci.sh 477`.

## Required CI rule

`wait-ci.sh` succeeds only when every required check is successful and the
required `CI / verify` aggregate reports `SUCCESS` for one unchanged, full PR
head SHA. Pending exit 8 and failing exit 1 from `gh pr checks` can contain
valid JSON and are parsed. Missing checks, unrelated successful checks,
stale-head results, drafts, conflicts, timeouts, and repeated API errors never
become green.

Run the helper with Codex `exec_command`. When it yields a `session_id`, continue
that same session with `write_stdin` until it exits. Keep the user updated during
a long wait. Do not create a separate monitor around the probe.

Do not reproduce CI failures by running standalone application gates locally.
The scoped before-push preflight is owned by `vesper-testing`, not PR review.
When CI fails, use `ci-failure.sh`, read the code, fix, push, and wait on the
new full head.

## Review rule

Run `review-status.sh` after CI. It paginates review data and distinguishes
`unrequested`, `pending`, `findings`, `clean`, and `unverified` using the exact
reviewer identity and current full head. Read open threads for findings.

For every finding you implement, reply on that thread after pushing, name the
fix commit and location, then resolve it. Never silently fix a thread and never
resolve one you did not address. Reply with reasoning and leave it open when
owner judgment is still needed.

Avoid repetitive correction loops. Reuse the worker's verified context,
attempt a materially different correction if warranted, and stop when a
finding needs an owner decision or no credible next attempt remains. Keep
unresolved findings open with the evidence and next action.

Read [references/operations.md](references/operations.md) when CI fails, review
findings exist, Codex needs another pass, the branch moved concurrently, or a
merge is authorized.

## Completion

A PR is eligible to merge when the current head is mergeable, `wait-ci.sh`
exits 0, required reviews and any pre-merge owner acceptance are satisfied,
there are no unresolved actionable findings, and addressed threads are
resolved with commit-naming replies. Recheck immediately before the squash
merge and verify GitHub reports it merged. Follow the Linear delivery skill
for branch cleanup and local sync; do not deploy.
