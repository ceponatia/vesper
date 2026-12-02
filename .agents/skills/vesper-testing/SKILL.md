---
name: vesper-testing
description: Decide whether a Vesper change needs a test, choose the one owning layer, and report what CI actually verified. Use before creating, expanding, or substantially rewriting tests, and when reviewing whether coverage is sufficient. No new test is a valid outcome.
---

# Make a Vesper testing decision

## Local execution boundary

GitHub Actions owns application verification. Before the first code push,
run the merged `pnpm preflight` entry point from the task checkout. Do not
run its application stages while implementing the entry point itself. Report
each pass, failure, and unavailable stage; never rerun an unavailable stage by
calling its checker directly. See [testing](../../../docs/testing.md#scoped-local-preflight)
for the bounds and selection rules.

Do not run standalone application tests (including Vitest), typecheck, lint,
build, or integration setup locally. A hand-written config, a different working
directory, or a direct invocation of the same checker is not an exception.
Other local checks remain limited to:

- `pnpm lint:docs` for documentation-only changes.
- Dependency-free offline helper fixtures with no application or service imports.

## Decide before writing

Answer these internally before writing:

1. The invariant, regression, contract, or failure mode the test would protect.
2. A realistic bad implementation that the test would catch.

Then search for existing coverage, static gates, and shared helpers. If another gate already catches the defect, or no plausible defect is identifiable, add no test. Read [admission and ownership examples](references/admission-and-ownership.md) when the decision is ambiguous.

Choose the lowest layer that owns the claim. Test the full behavior matrix once at that layer; higher layers prove only their connection to it. An integration test must depend on real persistence, transactions, concurrency, constraints, authorization across stored rows, or route/database wiring. Pure deterministic logic stays in a pure suite.

Prefer strengthening a nearby test over adding a parallel suite. Prefer table-, schema-, registry-, or property-derived assertions over copied case lists. Before adding fixtures or builders, read [existing helper lookup](references/existing-helpers.md).

## Rules that change the decision

- A bug fix needs the smallest regression test that fails for the observed bug, unless existing coverage already fails on the bad implementation.
- Degradation coverage asserts both the fallback and its diagnostic code.
- Registry coverage derives expectations from the registry; do not hand-copy its members into the test.
- Prompt tests assert structure and required content rather than full-text snapshots or incidental ordinals.
- Application tests use the configured fake AI provider; do not mock LLM calls at the fetch layer or restore provider credentials removed by test setup.
- Preserve literal pins only when the literal is the contract, such as a wire format, persisted hash, security allowlist, or migration compatibility value.
- A behavior-preserving refactor does not create a testing obligation. Fix tests that break only because private arrangement changed.

The lead reconciles the owning tests and verification after a coding task.
A second agent can help when independent review is useful but is not required
for every edit. See [test reconciliation](references/test-reconciliation.md).
Route genuinely unrelated defects through `vesper-linear-delivery`; do not
expand the current change into a test-debt cleanup.

## Finish with exact evidence

Name the test file changed, the claim it protects, and the CI job or script that actually selects it. A green aggregate `verify` result means all applicable jobs succeeded; it does not mean every repository suite ran.

Read [CI evidence](references/ci-evidence.md) before claiming integration coverage. Every ready code change runs the complete `app-int` inventory with strict database probes and standard Vesper authorization, and `verify` reconciles the evidence; cite that run's evidence summary at the tested head, not the file's presence in the repository. Do not substitute a prohibited local run.

If no test was added, say why: existing coverage owns the invariant, another gate catches the defect, or the change introduces no meaningful runtime behavior.
