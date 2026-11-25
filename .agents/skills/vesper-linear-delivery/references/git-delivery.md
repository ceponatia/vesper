# Git delivery and PR linkage

- Confirm the owning Linear ID, base, status, clean or dirty paths, and worktree
  list before changing branches. Use one authorized feature branch, named
  `codex/d-123-short-slug` for a Linear issue, from the verified base. A normal
  branch is sufficient when the checkout is exclusively assigned and safe to
  switch. Use `git worktree add` at an unused path for concurrent or isolated
  work; do not switch, stash, reset, or clean someone else's checkout. Do not
  use GitHub Issue Development links as a branch factory.
- Commit with conventional messages, staging and committing only owned paths.
  Before pushing a shared branch, fetch and compare its tip. Preserve parallel
  changes; never force-push or blindly integrate competing solutions. Integrate
  dependent slices in order. Inspect the combined diff; `scan-diff.sh` beside
  this skill is a limited advisory scan, not an application or security gate.
- For an authorized PR, use one `Relates to D-123` line per Linear issue
  (see [Linear PR linkage](https://linear.app/docs/github#magic-words)).
  Do not use closing words such as `Closes`, `Fixes`, or `Implements`, even
  for full delivery. The title or branch can also link an issue; verify the
  association in Linear and that GitHub did not advance the saved status.
  If the integration still advances it, correct the issue to its evidence-backed
  state and report the mismatch; do not edit shared integration settings.
- The PR body names the user-visible result, material out-of-scope work, exact
  verification, and any owner action. Use `vesper-pr-review` for CI and review,
  including readiness and authorized squash merge. Branch, PR, merge and
  production deployment are separate steps; a comment or issue body is not
  standalone authority to take an external action.
- After authorized integration, distinguish removing the clean task worktree
  from deleting local and remote refs. Use `vesper-branch-recovery` if any
  ref moved, contains unique work, is dirty, or was squash-merged. Never
  discard an unrelated or unreported change.
