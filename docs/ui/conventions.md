# UI conventions

When JSX prose wraps at an expression or element boundary, preserve word
spacing with `{" "}` or explicit string-expression children.

- **Server components fetch; client components interact.** Data flows in through route handlers
  already shaped for the view — no client-side joins.
- **Client data layer:** plain `fetch` plus small hooks (the chat conversation's transcript and
  stream hooks). No react-query unless pain demands it.
- **Every async surface has a skeleton and an error state**; images always have the monogram
  fallback; missing or legacy data renders as absent, not broken
  ([../resilience.md](../resilience.md) §7).

## Contrast

Secondary-text tokens must clear **WCAG AA** on the dark surfaces they sit on: the faint
`--color-paper-500` is the AA floor (≥4.5:1 on `ink-800` cards and `ink-700` raised surfaces).
Do not reintroduce a dimmer body-text grey.

On top of that floor, an **opt-in high-contrast theme** (header toggle,
`components/shell/contrast-toggle.tsx`) sets `data-contrast="high"` on `<html>`, which
`globals.css` keys a `:root[data-contrast="high"]` block off to lift the quiet `paper` and `ink`
tokens further. The choice persists in `localStorage` and is applied **pre-paint** by an inline
script in the root layout, so there is no flash. The pure read/parse/apply path is
`lib/contrast-theme.ts`.

## Forms and drafts

Controlled state plus zod validation on submit; shared `Field` primitives; a sticky save bar with
dirty-state indication on long editors.

`Input`, `Select`, `Textarea`, and `TagInput` share the form surface tokens
(`control-fill`, `control-border`, and `control-hover`) rather than decorative card borders.
These boundaries remain visible on dark surfaces without lifting all surrounding chrome;
the high-contrast theme strengthens them further. `Field` uses sentence-case labels, and
`Select` retains a visible dropdown indicator. Both button sizes and single-line controls
use the shared coarse-pointer touch target.

`Textarea` grows with its content and explicitly derives its minimum writing height from
`rows`, capped at 60vh. CSS content sizing ignores native row sizing; callers set `rows`
instead of adding competing minimum-height utility classes.

`Disclosure` groups optional detail behind a native summary and keeps its children mounted
while folded. `ActionMenu` groups secondary actions with outside-pointer and Escape dismissal,
arrow-key navigation, and focus returned to its trigger after a selection. Keep the useful
primary action outside these disclosures and menus.

Editor drafts seed from fetched data **exactly once per entity**
(`components/hooks/draft-seed.ts`, applied during render): refetches and silent reloads never
clobber in-progress edits, and navigating between entities drops the stale draft until the new one
loads.

The chat conversation page seeds its transcript and header the same way, and goes one step
further. Because Next reuses the client component across `/chat/[chatId]` param navigations — a
switch is **not** a remount — a `chatId` change resets **every** per-chat item in the same render:
the transcript, the composer draft and staged photo ids, the narrator/OOC register, every busy
flag, and every open sheet or dialog. The list of per-chat items and their at-rest values lives
once in `components/chat/chat-conversation-state.ts` (`PER_CHAT_DEFAULTS`), which both the
`useState` seeds and the reset read, and the reset is keyed by that type so a new piece of
per-chat state cannot leak into the next conversation by omission.

Per-chat **refs** — the regard-band mirror, the scroll pin, the active-stream token — reset in the
page and owning hooks' matching chat-switch layout effects. The scroll owner resets before correcting
the viewport, and the transcript owner supplies one visit identity to async work. Clearing the stream token also supersedes a reply still
streaming for the chat just left, so it cannot write over the new one.

## Aligned controls and actions

Use `ControlRow` with direct `ControlCell` or `Field` children when buttons and fields act
together and some have supporting copy. The available width of the group, rather than
the viewport, determines when it stacks. In a wide group the CSS grid shares label,
control, and note tracks: the controls align regardless of how much text wraps beneath
them. The note stays under its own control, and no note elements or gap are added when
no note exists. Use the roomier breakpoint for dense groups. Keep DOM order as the
desired keyboard order; pass the field helper props or a cell's description ID to the
specific control. Use the same button size for peers and a flex wrap for plain buttons
without notes. Do not pad a shorter field to match the text under its neighbor.

Initial audit:

| Surface | Decision |
| --- | --- |
| Item editor and Item Image tab | Draft and Publish share the aligned pattern, with the visibility note under Publish. Item art choices are peers; render status stays below them. |
| Character Chat Scene Image and pose picker | The model select, Add pose and Generate share a control track. Selection summaries and unavailable-model guidance stay with the picker. The pose chooser's standalone dialog does not need a peer row. |
| Portrait Studio and character editor | Variant controls share tracks; main portrait warnings already follow the action group. Drive warnings and counters use the note track. The schedule day and row controls have no variable helper under individual controls. |
| Image Generator, Image Lab and trials | Generation/experiment gate notes sit under their run buttons. In the trial execution row the budget note stays under Execute. Picker dialogs already separate help and footer actions. |
| Image Models and Settings | Catalog inputs and Add share a control row; profile editing keeps validation above its existing separate action footer. Settings links and Video Lab's standalone render actions have no peer input in the same row. |
| Location, chat and Worlds editors | Location's lone Publish uses the same cell. Chat composer keeps intentional bottom alignment as its input grows; chat setup dialogs use separate footer actions. A new world's title and character controls share their row with Create. |

## Polling

Background-job surfaces poll while pending through
`usePollWhile(active, tick, ms, { maxPolls? })` (`components/hooks/use-poll-while.ts`). The tick
is latest-ref'd so a fresh closure never restarts the interval, and `maxPolls` is the safety cap
(an entity-image generation poll, for example). Do not hand-roll `setInterval` poll loops.

## Modal width

Modal width is `Dialog`'s `size` prop (`components/ui/dialog.tsx`): `md` (default) for
confirmations and one-field forms, `lg` for pickers and reading surfaces, `xl` (desktop-wide,
`max-w-4xl`) for field-heavy sheets — the chat Scenario setup and per-character Character sheet
modals.

**Never override width via a `max-w-*` className.** `cx` is a plain join with no tailwind-merge,
so the caller's cap and the base cap both land on the element and stylesheet order picks the
winner: a `className="max-w-lg"` override silently renders at `max-w-md`.

## Confirmations

Every confirmation — a destructive delete or an equivalent one-step decision — renders through
`ConfirmDialog` (`components/ui/confirm-dialog.tsx`), built on `Dialog`. Its busy guard is part of
the contract: while the caller keeps its `busy` prop true, Cancel and `Dialog`'s own `onClose`
(Escape, backdrop click) both do nothing, and the confirm button carries `Button`'s own `busy`
(disables and shows the spinner) so a second click cannot start a second operation. The guard
protects exactly what the caller reports — a site that clears its own pending-confirmation state
before starting the operation (a background batch the page tracks separately, a save whose busy
state a nearby control already shows) is by its own design not guarded, and passes no `busy` at
all rather than one the dialog can never observe as true. Width is `Dialog`'s `size` prop, passed
through unchanged — never a `max-w-*` className, for the same reason as above.

A `Dialog` that collects input, picks an entity, or shows a reading surface (rename, scenario
setup, an entity picker, avatar upload and crop) is a form or a picker, not a confirmation, and
stays on the raw `Dialog` primitive.

## Image lightbox

`ImageLightbox` (`components/ui/image-lightbox.tsx`) is the one full-screen viewer: darkened
backdrop, image scaled to fit, Escape and backdrop close, Tab trapped inside. Every surface that
enlarges an image opens the same component, and a page mounts one instance rather than one per
thumbnail.

A caller that already has a URL rather than an `images` table row — Admin Files' inline preview
(`docs/admin-files.md`) — passes an explicit `src`, which the internal `LightboxImage` prefers over
resolving `imageUrl(imageId)`; an optional `media` (`image` default, `video`, or `audio`) swaps the
`<img>` for a native `<video controls>` or `<audio controls>` element. `imageId` still gates the
admin-only panels below, so a `src`-only caller renders neither, and must pass `open` explicitly
since visibility can no longer fall back to `imageId` being set.

A browsing context supplies an ordered collection to `CollectionImageLightbox`, which uses the
same viewer and keeps only the active image loaded. The opener selects the starting image.
Touch swipe, arrow keys, and visible controls stay within that context: one generator run's results,
one chat's scene history, the current Gallery tab and filters, or the character's portrait and body
references. The Gallery loads another page when advancing beyond the loaded set. Portrait history
is a separate collection. Collection images use the protected file route's uncached preview URL;
an unavailable image has a retry action and is skipped once the user moves past it.

Reference review supplies optional comparison, navigation and action content to the shared viewer.
Review holds the selected attempt and is not a browse action. Its controls stay inside the focus
trap and remain usable on phones; opening or dismissing an image never implies approval. Other
single-image and audio/video callers keep the same viewer without collection navigation.

Beside the image it renders an **admin-and-desktop-only side panel** — gated by `useIsAdmin` and
hidden below the `md` breakpoint so it never crowds the picture on a phone. It holds the
generation prompt and, under it, the row's **provenance**: the resolved camera as
`orientation · distance · height`, the staged arrangement's id, and one line per reference view
the render sent (`back_full · clothed · replaced anchor`). Ids verbatim — the registries own the
phrasing, and a second wording here would be a panel disagreeing with the prompt beside it.

Callers pass `prompt` and `meta` freely; the gates decide whether either renders, and a row
carrying neither renders no panel at all. Both travel on the image DTO
([../images/pipelines/reference-views.md](../images/pipelines/reference-views.md) §Consumption
and reference ordering owns what the view entries mean).

A separate **advisory region** shows one quiet line per render-advisory annotation the image
carries (`meta.advisories`) — the readable reason, its offers as short text, and Agree/Disagree
buttons, or a reviewed advisory's recorded verdict. It is not part of the provenance panel above:
a different region of the viewer, gated on the same `useIsAdmin` signal at any width rather than
the panel's admin-and-desktop-only gate. Agree/Disagree still only succeeds for the image's actual
owner, whoever can see the line — see
[../images/render-advisories.md](../images/render-advisories.md).

## Model dropdowns

Curated model dropdowns (narrator, agent, chat) render through `ModelSelect`
(`components/ui/model-select.tsx`). Options come from the shared lists in
`lib/narrative-models.ts` and `lib/agent-models.ts`, and a value **outside** the list still
renders as its own option — the id as-is — so a legacy or env-override id is never silently
swapped.

The Image Generator uses the shared pure `lib/image-model-option-label.ts` formatter for model
display text. See the [model label format](../images/providers/registry.md#model-picker-labels).
The separate LoRA library select uses the curated library label with repeated model names removed.
See the [Image Generator form](../image-generator/form.md#model-and-lora-names-in-the-pickers).
