# Web components

- Use the [UI conventions](../../../../docs/ui/conventions.md), shared [primitives](ui/), and [client API
  helpers](../lib/client/). Pushing a server import into a browser bundle is not a shortcut.
- Keep UI owned by its feature. Shared controls belong in the shared layer only when their behavior and
  constraints genuinely match.
- For substantial visual changes, follow [UI verification](../../../../docs/testing.md) and the applicable
  [live verification procedure](../../../../.agents/skills/verify/SKILL.md). Inspect the affected
  presentation at its intended layouts; do not infer live behavior from source.
