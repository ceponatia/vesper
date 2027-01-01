# Evaluation harnesses

- Start with the [harness index](README.md). Distinguish offline fixtures and CI evidence from measured
  provider behavior and deployed UI evidence.
- Use synthetic or explicitly authorized data. For an authorized provider run, use the [sandbox
  boundary](sandbox/README.md): the trusted reviewed launcher and credential broker are separate from the
  tree under test.
- A runner, dry-run plan, or available key is not permission to spend. Keep existing campaign admission
  and limits intact; do not revive a retired campaign or substitute production credentials.
- Missing diagnostic evidence is not automatically a gameplay failure. Record exactly what was exercised,
  keep evidence under ignored `eval-images/`, and use the [live verification
  skill](../../.agents/skills/verify/SKILL.md) only for authorized deployed work.
