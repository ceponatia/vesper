# @vesper/image-models

The place model families are allowed to be weird.

Every image model Vesper runs is reached through the same normalized render
path, and almost every one of them has something about it that path should not
have to know: an endpoint that wants its references addressed by number, an
endpoint that queues for eight minutes before it starts, an endpoint whose
negative-prompt field is accepted and then ignored. Before this package existed,
that knowledge lived as slug checks inside shared code — which is how a fact
about one model becomes a branch every model pays for.

**It is not a second capability system.** The probed registry row stays the
authority on provider wire fields: which key carries the prompt, whether the
reference input is one URI or a list, which optional controls the active version
exposes. Adapters own **behavior**; the probe owns **field truth**. A model with
no adapter renders exactly as it does today — `adapterForImageModel` returning
nothing is the ordinary answer, not an error.

Model behavior reference: [docs/image-models/](../../docs/image-models/README.md).
How an application executes an image operation: [@vesper/image-system](../image-system/README.md).
The image system joins the registered family behavior to the planner. Generic
endpoints can use their configured transport with no family adapter.

## The three pieces

### Features — what a model expresses

A feature is one semantic capability, stated once and reused: a prompt, several
numbered references, a seed, a LoRA, a requested output shape. Families
**compose** features rather than reimplementing them.

Features ask the **probed model record** their questions, and the rule that
follows is short: a feature never names a provider input field. It reads the
record's own vocabulary — control bindings, reference capacity, offered shapes —
and answers in Vesper's terms. A feature that carried a field name would be a
second, staler copy of a row an operator edits on the admin page, and the first
time a version moved a field the two copies would disagree in silence.

Where the record cannot honestly answer, a feature simply has no `isBound` hook,
and says so in its own doc comment. That is a legitimate state, not a gap.

The vocabulary is grown as needed. There is deliberately no master enum of every
capability an image model could conceivably have: an unused member is an
unproven claim.

### The composer — how a family binds them

`defineImageModel({ family, features, quirks })` produces an
`ImageModelAdapter`: a family name, the composed capability ids, and the
optional hooks — a prompt preparer, a request validator, execution hints.

Quirks are the small modules that contribute those optional hooks, and **each
hook may be claimed by exactly one quirk**. There is no last-wins: two dialects
quietly cancelling each other reads, from outside, as a prompt that was never
rewritten, so a second claim throws at definition time. That refusal is a
deliberate exception to this repository's prefer-degradation rule, which governs
runtime data; a definition is code, evaluated at module load, with no player and
no turn to protect.

Validation is the one place several contributors are legitimate. There the
feature refusals **accumulate**, so a caller sees every reason a pairing cannot
work rather than the first one somebody happened to list.

### The registry — which model gets which adapter

`adapterForImageModel(slug)` resolves through the model's **base** slug, so a
row pinned to `owner/name:version` for reproducibility keeps its family
behavior — for Replicate pins only: a Vesper-owned Civitai or fal identity is
registered verbatim and a `:`-suffixed spelling of one resolves nothing
([docs/image-models/README.md](../../docs/image-models/README.md) owns the rule). The Qwen family, the FLUX.2 klein bench-onboarding endpoints and the
FLUX.1 Kontext Dev endpoint and both Seedream endpoints are registered; the
production Flux checkpoints, Wan and SDXL use the generic path.

## The Seedream family

`bytedance/seedream-4.5` and `bytedance/seedream-5-lite` share one family
module and compose prompt, multi-reference and aspect features. The 4.5 endpoint
also composes `safetyToggle` but has no output-format control; 5 Lite composes
`outputFormat` but has no safety toggle. The model record supplies each active
version's reference capacity, size tiers, format binding and single-output
pins. The adapter contributes reference-capacity validation and leaves prompt
wording, wire assembly, download conversion and execution budgets at their
existing owners.

## The Qwen family

The reference implementation, and a worked example of why per-endpoint detail
needs a home:

| Adapter | What it is |
| --- | --- |
| `qwen/qwen-image-edit-2511` | Current instruction editor. Numbered references and one runtime custom LoRA when the active probed version exposes `lora_weights`/`lora_scale`. |
| `qwen/qwen-image-2512` | Text-to-image generator arm. Takes guidance; **ignores its negative field**. |
| `civitai/qwen-image-2.1` | Civitai's native Qwen Image 2.1 lane (`engine: "comfy"`, `ecosystem: "qwen"`, `model: "2.1"`). True-CFG guidance and steps, a negative prompt that acts when guidance is engaged, up to ten references, and a LoRA map. |

Both 20B endpoints share the family's reference conventions, and the editor
speaks its prompt dialect, which words Vesper's provider-neutral identity
sentence in Qwen's numbered form. Any prompt preparation an adapter
contributes is **idempotent**, and that is load-bearing: the render plan
hashes the prepared prompt and the transport prepares again on the way out,
so a second pass that changed the text would make a render refuse against its
own compiled prompt.

**The family boundary is the checkpoint, not the provider account.** Qwen
Image 2.1 sits in this same family string (`qwen-image`) because `QWEN_IMAGE_FAMILY`
names the checkpoint family, not a provider path — it belongs here for the same
reason `qwen/qwen-image-edit-2511` and `qwen/qwen-image-2512` do, despite
reaching Vesper through a different provider (Civitai, not Replicate). It is
still its own adapter with its own feature composition (`qwenImage21Features()`,
`families/qwen/image-2-1.ts`) rather than a variant of `qwenEditFeatures()`:
2.1 is a 7B single-stream DiT sampled with true CFG and a real step count, one
checkpoint that both generates and edits with up to ten references, and its
LoRAs (Civitai `baseModel: "Qwen 2.1"`, AIR ecosystem `qwen21`) are not
cross-compatible with the 20B family's (`baseModel: "Qwen"`, AIR ecosystem
`qwen`) — a fact the provider does not enforce, so Vesper's own render-time
gate is what tells them apart.

The edit adapter composes the semantic LoRA feature. The probed registry row is
still the authority on the actual provider fields: if a future version drops or
renames the bindings, the feature's `isBound`/validation fails rather than the
adapter inventing a field name. Migration 0118 repairs the long-lived built-in
2511 row whose capability snapshot predates LoRA-binding derivation, which is
what makes the Image Generator's capability-driven LoRA picker appear for 2511.

No shipped adapter carries execution hints. The hook stays because a hint is a
claim about an endpoint somebody watched misbehave — a startup budget for a
queue long enough to abort a run before it began, a retry count for that abort
— and an adapter states one only once such behavior has been observed. An
absent hint means the caller's lane default governs, so leaving the hook
unclaimed is the honest answer rather than a gap.

## Boundary

**May import:** `@vesper/image-core` and `@vesper/contracts`, each by package
name and each declared in this package's manifest.

**May never import:** the web application (no `@/` at all, and no relative path
that climbs out of this package), Next.js, anything database-shaped, Vesper's
character or chat contracts, ambient environment variables — and its two peers,
`@vesper/image-replicate` and `@vesper/image-sd`.

```text
@vesper/web → @vesper/image-system → @vesper/image-models → @vesper/image-core
@vesper/web → @vesper/image-sd → @vesper/image-core
@vesper/web → @vesper/image-replicate → @vesper/image-core
```

Equal rank means neither peer may import the other. This package says what a
family needs, the SD package defines recipes, the transport package knows how to
reach `api.replicate.com`; the application holds the credential and resolves
the model. The façade applies model behavior when it plans an image operation. `@vesper/image-core` sits **below** and may not
import this package either — model behavior reaches the render kernel through a
hook the application injects, never through an upward import.

**Universal runtime.** This package is browser/server portable, so its runtime
source evaluates no `process`, `Buffer`, `window` or `document`, imports no Node
built-in, and pulls in no server-only module. Its TypeScript project declares
`"lib": ["ES2022"]` and an empty `types` list, so a file that reached for one of
those would fail to compile before any lint gate saw it. Everything here is pure
data and pure functions: no persistence, no network, no clock, no randomness.
