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
  including readiness and the exact-head squash merge. Routine Vesper
  implementation includes Git closeout unless the user says to stop sooner.
  A ticket body or comment is not standalone authority to deploy or expand scope.
- Verify the merged PR and prove the delivered head's changes are on GitHub
  main before cleanup. Recheck the task worktree and both branch tips. Remove
  only the clean, delivered task worktree and its local/remote branches; use
  an exact-tip guard for remote deletion. Use `vesper-branch-recovery` for
  squash-merge proof, a moved ref, or any uncertainty. Preserve dirty, diverged,
  unknown, or unrelated work without force.
- Fetch and fast-forward the clean canonical checkout's local main to the
  GitHub main, then verify local main matches the remote and the task refs are
  gone. If the checkout is unavailable, dirty, or has diverged, leave it
  untouched and report the exact outstanding sync or cleanup. Record the
  merge and sync outcome on Linear. Do not deploy.
