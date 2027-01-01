# Vesper: Codex project instructions

## Start here

- Read any applicable scoped `AGENTS.md`, then inspect the issue, checkout,
  current code, and owning reference. Preserve concurrent edits and stay within
  the requested scope and authority.
- [Linear: Vesper](https://linear.app/snr-reverie/project/vesper-61a1ed9c2f64)
  owns issues, status, and acceptance; GitHub owns branches, PRs, and CI. For
  issue drafting, implementation, validation, or closeout, use
  [vesper-linear-delivery](.agents/skills/vesper-linear-delivery/SKILL.md).
- The lead may work directly or delegate independently useful slices; it owns
  integration, evidence, and the Linear handoff. Use the supported Sol 6.2
  effort appropriate to the work, honoring the user's explicit model choice.

## Project map

- `apps/web` is the Next.js app; `packages` contains reusable workspaces; the
  root owns tooling, migrations, and deploy configuration. Run pnpm from the
  root. Follow [architecture](docs/architecture.md) for imports, exports, and
  ownership; packages never import the app. Image work starts at the
  [image-system package](packages/image-system/AGENTS.md).
- For documentation edits, follow [vesper-docs](.agents/skills/vesper-docs/SKILL.md)
  and the [docs index](docs/README.md). Implement trust boundaries and degraded behavior as described in
  [resilience](docs/resilience.md); extend existing UI patterns and registries.
- Repository skills live under `.agents/skills/`. For agent or skill changes,
  use [vesper-skill-maintenance](.agents/skills/vesper-skill-maintenance/SKILL.md).
  Change canonical sources and regenerate Codex role files with `rolesync sync`.
  Use [vesper-task-context](.agents/skills/vesper-task-context/SKILL.md) for bounded
  delegation or session handoffs, not as a global reading list.

## Protect architectural decisions

- For important design decisions, state what must stay true and why in the
  owning reference or [decision record](docs/decisions/README.md). Where
  future edits could break the rule, add or reuse a link to that reference
  in the nearest relevant scoped `AGENTS.md`.
- Where practical, make violations fail in CI. Use the narrowest reliable
  safeguard, such as a type constraint, an import boundary, or a regression
  test that exercises the behavior. Reuse existing checks. If a rule still
  depends on review, note what the reviewer must verify and why.

## Verification and delivery boundaries

- GitHub Actions owns application verification. Before the first code push,
  use the merged, resource-capped `pnpm preflight` entry point from the task
  checkout; never run its app stages while implementing that entry point.
  If a stage is unavailable, record why and leave it to CI. Do not run
  standalone local app gates, builds, or database integration.
  [Vesper testing](.agents/skills/vesper-testing/SKILL.md) owns the exceptions
  and evidence rules.
- Use a branch and PR for code, configuration, dependencies, or workflow changes
  unless the user explicitly directs otherwise. Use conventional commits and
  [vesper-pr-review](.agents/skills/vesper-pr-review/SKILL.md) for current-head CI
  and review. The default Git closeout is to squash-merge eligible work after
  verification, remove the delivered task branch, and fast-forward local main
  as described in the Linear delivery skill. Do not add CI workflows or mutate
  live state without separate authorization. Do not deploy as part of delivery.
- Use [vesper-db-change](.agents/skills/vesper-db-change/SKILL.md) before changing
  schema or stored data, [vesper-model-onboard](.agents/skills/vesper-model-onboard/SKILL.md)
  for provider/model suitability or changes, and [verify](.agents/skills/verify/SKILL.md) for
  authorized Fly evidence. Confirm the actual target; never substitute a local
  app/database for deployed UI evidence. Paid tests require explicit scope.
- Keep QA artifacts under gitignored `eval-images/`. Never disclose
  credentials; leave live QA entities available for owner review. Their deletion
  needs explicit authorization.
