# Evaluation harnesses

Choose an existing harness by the question and type of evidence. An offline
plan proves what could run; CI verifies code against fixtures and test
services; a provider measurement proves only the admitted model, inputs,
and budget; [deployed verification](../../.agents/skills/verify/SKILL.md)
observes the authorized target. None substitutes for another.

| Question                                               | Entry point / owning guide                                                                 | Evidence boundary                                                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Does Character Chat preserve continuity and recall?    | [Offline checks](chat-diagnostic/check.mjs), [diagnostic guide](chat-diagnostic/README.md) | Offline and CI fixtures; live comparisons require an admitted plan.                          |
| Do facts and episodes rank relevant candidates?        | [Retrieval](retrieval/README.md)                                                           | Offline plan; measurements use disposable data and authorized embedding scope.               |
| Do typed schedules preserve intended activity?         | [Schedule kinds](schedule-kind/README.md)                                                  | Offline fixtures; the optional inventory reads a database, so use only an authorized target. |
| Is the materials kernel within its time budget?        | [Gate 1](engine-gate1/run.ts)                                                              | Deterministic local computation in its existing CI benchmark.                                |
| Do material projections survive a long equivalent run? | [Gate 2 soak](engine-gate2-soak/run.ts)                                                    | Database-backed; CI covers the bounded profile.                                              |
| Are comparisons using the same grading mechanics?      | [Narrator comparison](narrator-comparison/harness.ts)                                      | Shared helpers and CI tests; not a standalone runner.                                        |
| Does the trusted sandbox prevent unauthorized calls?   | [Sandbox](sandbox/README.md)                                                               | Synthetic CI probes; real provider calls require separate authorization.                     |
| What does the exact Featherless endpoint accept?       | [Featherless probe](featherless-narrator/README.md)                                        | Authorized provider probe through the trusted sandbox.                                       |
| Does garment guidance reduce contradictions?           | [Garment cues](garment-cues/README.md)                                                     | Free dry-run; measurement requires authorized provider calls.                                |
| Does visual-state guidance preserve continuity?        | [Visual-state cues](visual-state-cues/README.md)                                           | Free dry-run; measurement requires authorized provider calls.                                |
| How was the closed affordance-cue trial scored?        | [Affordance cues](affordance-cues/README.md)                                               | Archived campaign, offline inspection only; do not reopen.                                   |
| How does an endpoint interpret prompt controls?        | [Prompt programs](prompt-programs/README.md)                                               | Offline arms/templates; actual renders are paid.                                             |
| Does the scene composer plan the requested shot?       | [Scene-image composer](scene-images/README.md)                                             | CI tests for graders; comparison calls are paid text generation, not image renders.          |
| What are the Klein model's capabilities and costs?     | [Civitai Klein](civitai-klein-4b/README.md)                                                | Zero-spend default; actual submits require budget and admission.                             |
| Does the identity matrix lower to valid requests?      | [SD identity matrix](sd-identity-matrix.ts)                                                | Offline request dry-run; actual uploads and predictions require authorization.               |

Use the owning guide's guards and [verification policy](../../docs/testing.md).
That policy governs local execution even where a harness describes other modes.
Do not improvise a runner, put real data in a fixture, or infer spend permission
from an entry in this table.
