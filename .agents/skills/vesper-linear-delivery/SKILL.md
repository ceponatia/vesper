---
name: vesper-linear-delivery
description: Draft, implement, validate, or close Vesper Linear issues, link GitHub PRs without auto-closing issues, and file incidental bugs safely. Use when taking a Vesper work item from a planning chat into a separate Codex implementation or review chat.
---

# Deliver Vesper work through Linear

[Linear Vesper](https://linear.app/snr-reverie/project/vesper-61a1ed9c2f64) is
the source for work state, scope, decisions, and acceptance. GitHub holds
implementation, PR review, and CI evidence; never mirror a Vesper Linear issue
as a GitHub issue. The lead is accountable from intake to closeout and the only
writer to the owning issue unless the brief explicitly assigns another single
writer. A skill grants no authority beyond the user's request.

## Draft or pick up the issue

- Draft in Linear, using Vesper's issue template where available. Without a
  template, use **Outcome**, **Scope**, **Related docs**, **Agent validation**,
  and **Human acceptance** only if needed. Give each check an observable
  result and a verification surface. Put incomplete drafts and named open
  decisions in **Backlog**; move to **Todo** only when someone can implement
  from the saved issue without the authoring chat. Prefer native sub-issues
  and blocked-by links over a second status list. Verify saves by rereading.
- In a fresh chat, read the issue by ID, its open checkboxes, attachments,
  relevant comments and documented decisions, and any actual dependency or
  owning reference. Verify project, current status, and readiness. Confirm
  material missing choices only; continue independent authorized work.
- Move to **In Progress** when implementation actually begins. Preserve scope,
  other edits, and current state. Use [Git delivery](references/git-delivery.md)
  for branches and relation-only PR links.

## Build and review

- Work solo for small or interdependent changes. Actively consider independent
  discovery, disjoint implementation, and review slices. Delegate when the
  extra perspective or parallelism helps; set no quota. Brief by outcome,
  acceptance, checkout and owned paths, dependencies, authorized actions, and
  required evidence. Review the combined result, not just each worker's report.
- Before the first code push use the merged, resource-capped preflight in
  `vesper-testing`. Fix its reported failures; record unavailable checks for
  CI instead of invoking stand-alone gates.
- Use `vesper-testing` for test admission and evidence. The lead reviews the
  work and completes agent validation; it may delegate a review pass without
  waiting for the user to arrange one. Seek an independent review for material
  authorization, persistence, migration, replay, concurrency, or spend risk;
  if unavailable, disclose the missing review rather than imply it happened.
  Use the specialist skill for the affected system.
- Set **In Review** once the change is ready for verification. Leave one
  plain-English handoff comment: what someone can now do, the evidence (or
  pending evidence), and what remains, with links. Update the handoff or add
  a concise result when evidence or next action changes.
- Update related Linear reference docs in place, removing superseded wording
  unless the document intentionally keeps history. Use PM-level field
  meanings, rules, and workflows without code examples. Keep implementation
  details with source or repo docs (`vesper-docs`). Draft doc edits if needed
  before release; don't publish unreleased behavior as live. Record a real
  docs blocker or that no reference changes apply.

## Validate and close

1. Validate each **Agent validation** item through the stated surface or a
   demonstrated equivalent. Check off only evidence-backed results, cite
   the PR/run and exact revision or environment as applicable, and distinguish
   code review, CI, browser observation, merge, and deployment. A green
   aggregate or a merged PR is not proof of an individual check.
2. **Human acceptance** is for actual owner judgment: short in-app steps,
   an expected result, and a reachable URL/build or fixture. Do not make the
   user run scripts or do ordinary agent verification. Check only after
   explicit human confirmation of the outcome. Ask only if an actual human
   check, material decision, or permission is needed.
3. Read the latest issue, edit only supported boxes, preserve exact text/order
   and concurrent changes, then reread the saved body and handoff. Leave
   failed, inaccessible, or unverified checks unchecked with the reason and
   next action. If legitimately not applicable, record why without calling
   it passed; get a scope ruling if removing a required condition.
4. **Close out Git by default:** once implementation and required review are
   complete, all applicable agent checks and any required pre-merge human
   acceptance pass, and CI is green on the exact mergeable head, follow
   [Git delivery](references/git-delivery.md) to merge, clean the delivered
   task branch, and synchronize local main. Respect a user hold or stricter
   repository protection. This workflow does not deploy.
5. **Done** only when the saved checklist and evidence cover all applicable
   agent and human requirements, relevant docs are current, and agreed
   delivery is complete. Otherwise leave ready work **In Review** and name
   what's pending; if implementation isn't ready, keep or return it to
   **In Progress**. Don't rely on merging or a status sync to close work.
   When Linear is inaccessible or the save cannot be confirmed, report the
   exact pending change and leave closure unverified.

## Route incidental bugs

An unresolved failure of this issue's acceptance still blocks this issue,
even when tracked separately. For a genuinely incidental bug, search Linear
for the same symptom and expected behavior first. Relate an existing match
instead of filing a duplicate. Otherwise file one small Bug in the Vesper
project with steps, actual/expected behavior, build or environment, source
issue link, and safe evidence. Resolve the team's actual native **Triage**
intake/status and verify the saved issue reached it. If unavailable, report
that and, if filing is authorized, use **Backlog** with an explicit
`Needs triage` note (not a claim of routing or a new label). Do not alter
team-wide settings or the Linear Loop.
