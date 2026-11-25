---
name: vesper-docs
description: Author technical reference documents and ADRs under Vesper docs/. Use when editing repository documentation or deciding where a technical fact belongs. Linear issues and PM-level references follow vesper-linear-delivery.
---

# Vesper information ownership

The repository owns technical facts and Git records implementation history.
Use `vesper-linear-delivery` for issues, work state, and PM-level Linear
reference docs. Record a technical detail once at its owning seam. A settled
architecture decision whose rationale prevents re-litigation may warrant an
ADR; a plan, roadmap, or status report does not belong under `docs/`.
Evaluation outputs belong under gitignored `eval-images/`.

## Load only the needed procedure

- **A document under `docs/`:** read `docs/README.md`, then the owning system
  page and [durable document rules](references/durable-docs.md). That reference
  owns the no-dynamic-state rule, its three date exceptions, style guards, and
  validation checklist. Use [the reference template](templates/reference-doc.md).
- **An ADR:** also read `docs/decisions/README.md` and use
  [the ADR template](templates/adr.md). An unresolved choice starts in an issue;
  an ADR records the settled decision when its rationale merits preservation.

## Finish within scope

For a system behavior change, update its owning reference in the same change.
When two pages define the same fact, retain one owner and link to it; do not
maintain synchronized copies. Index added pages at their own tier according to
`docs/README.md`.

For repository document edits, run `pnpm lint:docs` and inspect the changed
Markdown. Issue-only work requires verification of the saved issue and native
relations instead. Neither route authorizes unrelated issue filing, publishing,
production actions, or extra owner confirmations; follow the current request.
