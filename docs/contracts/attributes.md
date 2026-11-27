[← Contracts index](README.md)

# Attribute system

Attributes are the individual descriptive facts about a character — eye color, hair length, height, and so on. They are defined as data in a registry, so the vocabulary can grow without touching code or the database.

## Ids and definitions

Every attribute id is `category.name` — e.g. `eyes.color`, `hair.length`, `build.height`. Categories are a closed list in `attributes/category-ids.ts`; you extend it by adding to the array.

Each attribute is described by an `AttributeDefinition`:

```ts
type AttributeDefinition = {
  id: `${AttributeCategory}.${string}`;
  label: string;
  kind: "physical" | "biological" | "presentation" | "cultural" | "condition" | "sensory";
  category: AttributeCategory;
  valueType: "enum" | "enum_list" | "number" | "text" | "flag";
  description: string;
  mutability: "inherent" | "mutable";
  allowedValues?: readonly string[];                       // enum / enum_list
  min?: number; max?: number; unit?: string;               // number
  bodyLocationId?: string;
  appliesToBodyPlans?: readonly string[];
  excludesBodyPlans?: readonly string[];
  supersededByIntimateRegions?: readonly string[];
  requiresIntimateRegions?: readonly string[];
  appliesToEntityKinds?: readonly ("character" | "item" | "location")[];
  aliases?: readonly string[];
  promptHints?: readonly string[];
  narratorGuidance?: Record<string, string>;               // enum member → gloss
  excludeFromPrompts?: boolean;
  renderNoneInPrompts?: boolean;
  coreVisual?: boolean;
  renderVisual?: boolean;
  imageAppearance?: {
    class: "core" | "reinforcement" | "fine" | "fallback";
    referenceFreeRequired?: boolean;
    minimumFraming?: "close_up" | "portrait" | "waist_up" | "full_figure" | "wide";
    maximumFraming?: "close_up" | "portrait" | "waist_up" | "full_figure" | "wide";
    ordinarySilhouette?: boolean;
    omitValues?: readonly string[];
  };
  defaultValue?: string | string[] | number | boolean;
  imageReveal?: "shape" | "skin";
  identityAnchor?: boolean;
  autoDefaultExcludes?: readonly string[];
  activatesGroups?: Record<string,
    { intimateRegions?: readonly string[]; bodyFeatures?: readonly string[] }>;
};
```

### What each field means

- **`id`** — `category.name`, e.g. `eyes.color`.
- **`label`** — Human-readable name shown in editors.
- **`kind`** — Which family the attribute belongs to (see below).
- **`category`** — The attribute's category, from the closed list (`category-ids.ts`).
- **`valueType`** — The shape of the value (see below).
- **`description`** — Plain-language explanation of the attribute.
- **`mutability`** — `inherent` or `mutable` — who is allowed to change it (see below).
- **`allowedValues`** — The legal choices, for `enum` / `enum_list` attributes.
- **`min` / `max` / `unit`** — Range and unit, for `number` attributes.
- **`bodyLocationId`** — Links the attribute to a node in the body tree ([body.md](body.md)).
- **`appliesToBodyPlans`** — Body plans this attribute applies to (default: all).
- **`excludesBodyPlans`** — Body plans this attribute is excluded from.
- **`supersededByIntimateRegions`** — Intimate region groups whose presence makes this attribute **inapplicable**: when any listed group is on in the body-config, the region's own attributes own the fact and `realizeBody(...).isAttributeApplicable` drops this one. Today `chest.size` (chest build) and `chest.hair` list `breasts` — see [body.md](body.md) §The realized body. Every entry must be a real region group (contracts test).
- **`requiresIntimateRegions`** — Intimate region groups at least one of which must be on in the body-config for this attribute to **apply**: the mirror of `supersededByIntimateRegions`, checked beside it in `realizeBody(...).isAttributeApplicable`. Today `build.pregnancy` lists `vulva` — see [body.md](body.md) §The realized body. Every entry must be a real region group (contracts test).
- **`appliesToEntityKinds`** — `character`, `item`, or `location` (default: character only).
- **`aliases`** — Words that resolve to this attribute when mentioned in text — e.g. "ginger" → `hair.color`.
- **`promptHints`** — Phrasing guidance for the prompt builders.
- **`narratorGuidance`** — **Per-value** gloss: a partial map from enum member to a short authored meaning ("cheesy" → "dense fermented funk, like aged cheese …"), rendered inline as a parenthetical wherever a read-side prompt states the resolved value (chat + session `attributePhrase`) and on each listed choice write-side (`describeConstraint`, picker tooltips). Image prompts never render it. **Sparse by design** — gloss only ambiguous or game-calibrated members. **Orthogonality rule:** a gloss describes only its own attribute's dimension (in-dimension ordinal context is fine; another attribute's dimension — e.g. height words in a `frame` gloss — is an entangled-vocabulary bug to fix in `allowedValues`, not to launder through the gloss). Keys must be `allowedValues` members, enum/enum_list only — enforced at group-definition time + registry tests.
- **`excludeFromPrompts`** — Stored, authored, and editable, but omitted from **every** generated prompt (image, narrator, chat) — a scaffold field no render path reads (e.g. `identity.natal_sex`). Drop the flag in the same change that adds the render logic.
- **`renderNoneInPrompts`** — Opt-in to render a resolved `"none"` in generated prompts. By default every prompt builder **elides** a `"none"` value (`promptValueWithNoneElided` in `value.ts`, applied in the image builders' `formatAttributeValue` and chat's `attributePhrase`; enum_lists have their `"none"` members filtered): "nose piercings: none" spends tokens to plant the very noun we don't want, and image models sometimes paint the mentioned feature anyway. Set only where the absence IS the appearance fact the model would otherwise invent around — today `vulva.pubic_hair_density` (fully bare) and `vulva.swelling` (doesn't swell when aroused), both with a `narratorGuidance` gloss turning the bare token into an explicit negative. Requires `"none"` in `allowedValues` (enforced at group-definition time). Storage/editing never affected — a stored `"none"` still pins the value down in the editor, unlike *unset*, which invites forge/narrator inference.
- **`coreVisual`** — Always filled at character creation — first by forge inference, then a seeded default from `allowedValues` (enum only).
- **`renderVisual`** — The second always-filled tier: silhouette/face-structure enums a scene render re-invents per image when unset (face/nose/brow/lip shape, hair length/texture, chest build or breast size, waist/hips, limb builds …). Same forge range-emission + seeded fill as `coreVisual` (`fillVisualDefaults`); with a realized body the fill seeds only the flagged attributes that body applies, so a body with breasts receives `breasts.size` and one without receives `chest.size`, never both. An intimate definition carrying the flag is the one intimate vocabulary the forge model sees, so a concept-stated `breasts.size` is emitted rather than invented (`docs/authoring/character-forge.md` §The attribute agent). **Autofill metadata only** — the flag is not image-projection policy (`imageReveal` and the reveal path own that). Enum-only; mark sparingly.
- **`imageAppearance`** — Registry-owned image-description selection policy (see **Image appearance selection** below). It is independent of `coreVisual` / `renderVisual` creation filling, `identityAnchor` forge inference, `imageReveal`'s scene-body reveal, and the observer-recognition catalog.
- **`defaultValue`** — Curated registry default (female-leaning where gendered — owner ruling 2026-07-11). `seedRegistryDefaultValues` stores these on a **truly blank** character *or persona* at create time (plus the body-config the seeded gender implies — see `docs/contracts/body.md` §Body-config); the editor's `defaultValueFor` prefers it when materializing a row. The forge does NOT use it for unconstrained fills — its concept-hashed variety is deliberate. Enum defaults are validated against `allowedValues` at group-definition time.
- **`materializeDefault`** — **Persisted-baseline** tier: the `defaultValue` is materialized as a stored fact on **every** grounding — blank, forged, imported, cloned, persona create, profile PATCH (which re-materializes a removed row: the value is editable, the fact has no blank state) — via `materializeRegistryDefaults` / the body-aware `materializeBodyDefaults` (respects `realizeBody` applicability + species-narrowed vocabulary). Fill-only, `source: "creation"`, versioned `sourceId` `registry-default:<category>:vN`, so manual/narrative always wins. The editor mirrors the no-blank-state contract (`isClearableAttribute`): a flagged field offers no "clear" and no blank enum option — unset, its control rests dimmed on the default the server will store; any pick is `source: "manual"`. Today: the four foot structural fields (`feet.size/arch/nails/toes`, defaults `average/average/trimmed/average` — pinned in `registry.test.ts`) — never `feet.smell` (a default must not manufacture scent/moisture/contact). Requires `defaultValue`; enforced at group-definition time. Existing rows: `pnpm db:backfill-registry-defaults [--dry-run]` (counts by field/site before applying; compare-and-set per row, so it is safe against a live application — a concurrently edited row is re-read and replanned, never clobbered).
- **`imageReveal`** — Whether/when this attribute appears in a full-body image (see **Image reveal tiers** below).
- **`identityAnchor`** — A defining physical trait inferred first at forge time; it conditions the plausible ranges for unset core visuals ([../authoring/character-forge.md](../authoring/character-forge.md)). **Physical attributes only** — never personality, voice, behavior, or role. New anchors are one-line registry edits.
- **`autoDefaultExcludes`** — Enum members that are valid to pick but never chosen as an *automatic* default (forge fallback fill / picker add). E.g. minor apparent ages exist for background characters, but no one defaults to one.
- **`activatesGroups`** — A creation-time body-config **seed** keyed by enum value (never a lock). E.g. `identity.gender = "female"` seeds the intimate regions `vulva` + `breasts`. Read by `seedBodyConfigFromAttributes` on all three creation paths (forge, character create, persona create — `docs/contracts/body.md` §Body-config); the editor stays authoritative.

### Attribute kinds

`physical` · `biological` · `presentation` · `cultural` · `condition` · `sensory`

### Value types

| Type        | Holds                                               |
| ----------- | --------------------------------------------------- |
| `enum`      | One value from `allowedValues`.                     |
| `enum_list` | Several values from `allowedValues`.                |
| `number`    | A number within `min`–`max` (with optional `unit`). |
| `text`      | Free text.                                          |
| `flag`      | A simple on/off.                                    |

### Mutability

| Value      | Who can change it                                                                                                                                         |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inherent` | Only a human (`manual`) or a supernatural transformation (`magic`). Narrative drift is rejected at the overlay write boundary (`overlaySourceMayChange`). |
| `mutable`  | Any source.                                                                                                                                               |

### Image appearance selection

`imageAppearance` admits a resolved attribute to the shared character-image
projection ([../images/character-prompts.md](../images/character-prompts.md)
§Registry-backed image appearance). An attribute without this field does not
enter that projection. The field does not change storage, editor visibility,
forge filling or observer recognition.

| Member                  | Meaning                                                                                                                     |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `class`                 | Selection role: `core`, `reinforcement`, conditional `fine` detail, or sheet `fallback` behind a current owner.             |
| `referenceFreeRequired` | Marks an applicable core value whose absence makes a reference-free character render incomplete.                            |
| `minimumFraming`        | Tightest eligible band: `close_up`, `portrait`, `waist_up`, `full_figure`, or `wide`.                                       |
| `maximumFraming`        | Widest eligible band; facts render only inside the inclusive minimum-to-maximum range.                                      |
| `omitValues`            | Valid stored enum members that deliberately add no image instruction; every member must occur in `allowedValues`.           |
| `ordinarySilhouette`    | Allows the one approved intimate shape fact to enter an ordinary character-image description through clothing.              |
| `phrase`                | How the value reads as prose instead of as a label (see **Appearance phrases** below).                                      |

**Set `maximumFraming` to the widest band at which the fact still earns its
words.** A feature whose *shape* reads at portrait distance may say `portrait`;
a detail only a tight crop resolves — brow density, teeth, skin texture, a small
piercing — says `close_up`, so it drops out of portrait, waist-up and wider
shots rather than spending a clause on a few pixels.

The projector still applies `excludeFromPrompts`, nonvisual-kind filtering,
the ordinary `none` elision and realized-body applicability. It carries the
attribute source and canonical truth fingerprint as provenance while
`formatAttribute` supplies the label form and `formatAttributePhrase` the prose
form beside it. A valid subject-bound
identity reference satisfies stable reference-free completeness for that
subject, but available values remain text reinforcement.

### Appearance phrases

`imageAppearance.phrase` says how an attribute's value reads as prose. Without
one the attribute reaches an image prompt in its `Label: value` form, and a
sentence built from several of them reads as a registry listing ("She has
musculature: lightly toned and weight presentation: slim"). With one it reads as
a noun phrase, and a prose dialect can compose several into a single clause.

| Member            | Meaning                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| `group`           | The feature clause the fragment belongs to: `build`, `hair`, `face`, `skin`, `eyes`, or `other`.                  |
| `role`            | What the fragment does there: `adjective`, `with` (a whole noun phrase), or `trailer`.                            |
| `fragment`        | The fragment template applied to every value with no entry of its own.                                           |
| `fragmentByValue` | Per-enum-member fragment templates; a listed member overrides `fragment`.                                        |
| `standalone`      | The standalone noun phrase, overriding the form derived from the role.                                           |
| `order`           | Where the fragment sits among its group's pieces of the same role; an integer, 0 without one.                    |

The group and role vocabulary is `@vesper/image-system`'s
(`prompt-program/appearance-phrase.ts`); the registry owns the words and the
engine owns the grammar, so no attribute id reaches a dialect.

A template interpolates the resolved value two ways: `{value}` is the humanized
value `formatAttributeValue` renders (`mid_back` → "mid back"), and `{compound}`
is the same value hyphenated (`mid_back` → "mid-back") for a modifier standing in
front of its noun. An indefinite article the template writes agrees with what
follows it, so `"a {value} bust"` renders "an ample bust".

`formatAttributePhrase` returns both the fragment and the standalone noun phrase
a consumer states on its own. The standalone is derived from the role —
`adjective` → "{fragment} \<group noun\>", `with` → "{fragment}", `trailer` →
"\<group noun\> {fragment}" — with the article the group noun needs, and
`standalone` overrides it. `other` has no group noun, so an `adjective` or
`trailer` phrase there must declare `standalone`.

`order` is how the registry states the order English puts the words in. Facts
reach a dialect in the projection's order — alphabetical by attribute id — which
would put a colour before a condition ("dark-brown healthy hair") and muscle
before weight ("a lightly toned, slim build"); both read backwards, and the
position is a property of the words rather than of the claim that carried them.
Within a group a composing dialect lays each role's pieces out ascending by
`order`, ties keeping claim order, so a higher number means the opposite thing on
either side of the noun: an `adjective` precedes it, so higher sits closer, and a
`trailer` follows it, so lower does. `hair.color`, `eyes.color`, `skin.tone` and
`build.musculature` declare 1 as the adjective nearest their noun, and
`hair.length` declares 1 so an arrangement trailer precedes it ("hair worn loose
to mid-back"). Everything else declares none and reads in claim order.

At least one of `fragment` / `fragmentByValue` is required, and
`fragmentByValue` keys must be `allowedValues` members of an enum or enum_list —
both enforced at group-definition time. A value with neither a template nor an
entry keeps the label form, which is the honest answer for a member with no
natural phrase (`hair.arrangement: "other"` means "read the styling text"). So
does an attribute that declares no phrase at all: free text cannot be templated,
and `identity.gender` is worded by the image lane's pronoun policy rather than
here.

`ordinarySilhouette` is valid only on `breasts.size` together with
`imageReveal: "shape"`; group-definition validation rejects it anywhere else.
The realized body makes `chest.size` inapplicable whenever the `breasts` region
exists, so an ordinary prompt receives either chest build or the coverage-safe
bust silhouette, never both. Other breast fields remain governed by the
intimate reveal path and its exposure rules.

### Image reveal tiers

`imageReveal` controls whether an attribute appears in a full-body image ([../images/pipelines/scene-subjects.md](../images/pipelines/scene-subjects.md)):

| Value    | When it's described                                                                                        |
| -------- | ---------------------------------------------------------------------------------------------------------- |
| `shape`  | Reads *through* clothing — breast size, waist, hips, leg build, pregnancy — so it is **always** described. |
| `skin`   | Only when the region is bare or sheer — nipples, leg hair, toenails.                                       |
| *absent* | Not part of the scene subject's reveal line.                                                               |

`shape` is the silhouette a *clothed* body still has. Breast shape, augmentation
and fullness are `skin`, not `shape`: a garment flattens surface shape into
whatever the garment does, so stating one on a covered torso describes a body the
picture does not contain. `breasts.size` is the one bust fact clothing does not
hide, and it stays the only `ordinarySilhouette` exception.

Consumed by the scene render.

## Groups and the central registry

Each category lives in one file under `attributes/categories/` (`eyes.ts`, `hair.ts`, …) and exports its **definition bundle** via `defineAttributeGroup`. The closed list of category ids is in `attributes/category-ids.ts`.

> A "group" is a category's bundle of definitions — **not** a body section. Anatomical sections are body **locations** ([body.md](body.md)).

`attributes/registry.ts` derives everything — including each id's value schema — from the bundle list:

```ts
export const attributeRegistry = buildRegistry(attributeGroups);
// .definitions, .byId(id), .parseValue(id, raw) → typed value or issue list,
// .resolveAlias(text), .forCategory(cat), .forBodyLocation(loc)
```

**To add attributes:** edit or create one file under `attributes/categories/` and add it to the `attributeGroups` array. Types, validation, alias resolution, and prompt hints all follow automatically. A registry test asserts that ids are unique, every enum has ≥2 values, and aliases don't collide.

## The shared registry spine

The index + value-parser machinery is **shared**. `contracts/registry` exposes a generic `buildRegistryCore({ definitions, valueSchemaFor, validate, idLabel })` — a duplicate-id guard plus a per-id `parseValue` — that two registries build on:

- the **attribute** registry (adds category / body-location / alias lookups), and
- the personality **trait** registry (adds band readout + lexicon — [relationships.md](relationships.md) §Disposition).

One spine, two registries, so traits inherit the same machinery without duplication.

## Starter vocabulary

The starter set is roughly 120 attributes across all categories (the table below lists the everyday + morphology groups; the intimate-anatomy groups add the rest). (Expansion toward aionchat's per-anatomy granularity is expected — the group mechanism is the contract, the vocabulary is not.)

| Category group           | Attributes                                                                                                                                                                                                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| identity                 | gender, natal_sex, apparent_age, heritage                                                                                                                                                                                                                         |
| build                    | height, frame, musculature, weight_presentation, pregnancy                                                                                                                                                                                                        |
| skin                     | tone, undertone, texture, markings                                                                                                                                                                                                                                |
| hair                     | color, length, texture, density, strand_thickness, condition, arrangement, style                                                                                                                                                                                  |
| eyes                     | color, shape, pupil, luminosity                                                                                                                                                                                                                                   |
| face                     | shape, freckles, expression_default                                                                                                                                                                                                                               |
| nose                     | shape, size, piercings                                                                                                                                                                                                                                            |
| brows, lips, teeth, ears | brows; lips (fullness, shape, piercings); teeth (shape — even … sharp_canines / fanged / serrated — condition); ears                                                                                                                                              |
| horns                    | shape, length, count, texture, color                                                                                                                                                                                                                              |
| neck, shoulders, chest   | neck (length, throat_prominence); shoulders (width, slope); chest (size — the **chest build**, `flat … barrel` — and hair, both only on a body without the breasts region)                                                                                        |
| wings                    | type, shape, span, color, carriage                                                                                                                                                                                                                                |
| waist, hips, buttocks    | waist (definition); hips (width); buttocks (size, shape, firmness, cheek_separation, dimples, texture, hair, sensitivity)                                                                                                                                         |
| anus, perineum           | Universal but **moderation-gated** below-waist anatomy (present on every body, like buttocks, but in `INTIMATE_ATTRIBUTE_CATEGORIES`). anus (appearance, color, tightness, texture, hair, sensitivity, lubrication, scent); perineum (texture, sensitivity, hair) |
| tail                     | type, length, tip, color                                                                                                                                                                                                                                          |
| arms, hands, legs, feet  | arms (build, hair); hands (size, texture, nails); legs (build, length, hair); feet (size, arch, nails, smell, toes)                                                                                                                                               |
| voice                    | pitch, timbre, accent, cadence                                                                                                                                                                                                                                    |
| presentation             | style, grooming, scent_baseline                                                                                                                                                                                                                                   |
| movement                 | gait, posture_default                                                                                                                                                                                                                                             |

A few notes on this vocabulary:

- **Identity is free text where it must be.** `gender`, `apparent_age`, and `heritage` are all flagged `identityAnchor`. `heritage` is free text because real-world ethnicities and fantasy ancestries can't share a closed list. Structural **species** is *not* an attribute — it's `CharacterProfile.speciesId` ([body.md](body.md)).
- **`apparent_age` has an image floor (owner ruling 2026-07-29).** The band `eighteen` is the youngest age an IMAGE prompt may state — "teen" is ambiguous (could read 15–17), so the image age vocabulary (`imageAgeBandPhrases`, `contracts/images/character-adapter.ts`) states explicit adult wording for `eighteen`+ and **no age text at all** for the minor bands (infant…teen), which remain narrator-only vocabulary for background characters. The character adapter records a withheld minor band as a designed suppression, never as a missing anchor.
- **`gender` encodes natal sex for ambiguous presentations.** The androgynous and nonbinary presentations are split by sex at birth — `androgynous_born_female` / `androgynous_born_male` / `nonbinary_born_female` / `nonbinary_born_male` (alongside plain `female` / `male`) — so image generation renders the right underlying build (an androgynous look reads very differently on a natal-female vs natal-male frame), and so each born-variant seeds the matching natal anatomy via `activatesGroups` (overridable in the editor). The value humanizes straight into the image subject phrase ("androgynous born female").
- **`natal_sex` is a scaffold field** (`identity.natal_sex`, enum `female`/`male`): a structured sex-at-birth field, distinct from presented `gender`. It is flagged **`excludeFromPrompts`** — stored, authored, and editable, but absent from every generated prompt (image, narrator, or chat); the gender born-variant is what carries natal sex into rendering. The editor surfaces it **only for an androgynous / nonbinary presentation** (it's redundant for plain `female` / `male`). To wire it into prompts, drop `excludeFromPrompts` and add the render logic to the attribute-iterating builders that skip it; the wider design question — intersex/trans handling, a model-facing definition of what each gender means in-game, and whether it supersedes the gender born-variants — is undecided.
- **Supernatural / non-human palettes are first-class.** `skin.tone`, `eyes.color`, and `hair.color` carry unnatural options (ashen / grey / blue skin, gold / red / solid-black / glowing eyes, fae hair), and `eyes.pupil` (vertical-slit, goat) reads non-human. All of these are flagged `autoDefaultExcludes`, so a human is never *auto*-assigned one — the forge or editor may still pick them, and a species rule can require them.
- **Synthetic sensory values are registry members with species fences.** Constructed-body scent, taste, texture, sensitivity, and voice values live in `attributes/shared-values.ts` and are spread only into the relevant enums. `organicHumanoidSensoryRules` disallows those members for Human and every existing biological humanoid (including Organic Android); Synthetic Android inherits the expanded lists. This keeps stored values globally parseable while the realized body gives each editor/forge only its valid vocabulary.
- **Piercings are attributes; the jewelry is wardrobe.** `ears.piercings`, `nose.piercings`, and `lips.piercings` describe the piercing *holes* (permanent/presentation body detail); the removable pieces worn in them are clothing items with a jewelry subtype ([items/README.md](items/README.md) §Clothing subtypes). Prompts mention both when present.
- **`build.pregnancy` is its own silhouette dimension.** It stages visible gestational shape and is gated on the `vulva` region via `requiresIntimateRegions`; it is never encoded through `weight_presentation` or any other build dimension.

## Values with provenance

A character never stores a bare value. Every attribute value carries where it came from:

```ts
type AttributeValue = {
  id: AttributeId;
  value: unknown;          // validated via registry.parseValue
  source: "base" | "creation" | "condition" | "injury" | "item"
        | "magic" | "environment" | "narrative" | "manual";
  sourceId?: string;       // e.g. the condition id
  note?: string;
};
```

The `source` enum is extensible by design: add the value, slot it into the precedence list, and update this doc.

**Where values live:** base values live on the character **profile**; runtime overlays (a haircut, a sunburn) live in participant **state** and shadow the base value by id.

**How conflicts resolve:** `resolveAttributes(profile, state)` returns the effective view, last-write-wins by source precedence (highest first):

```
manual  >  condition / injury / item / magic / environment  >  narrative  >  creation  >  base
```

The sources, the precedence order, and the last-write-wins resolver are the shared `contracts/registry` provenance spine (`provenanceSources`, `SOURCE_PRECEDENCE`, `resolveProvenance`). `resolveAttributes` and the traits' `resolveTraits` are thin aliases over it.

## Renaming vocabulary (data edit + one-off sweep)

Vocabulary changes are **data edits in the registry, never schema migrations** — but renaming an enum member (or re-scoping an attribute's `allowedValues`) is the one edit that can *invalidate stored values*: a value no longer in `allowedValues` fails `parseValue` and degrades away on read, silently losing authored detail. Adding values is always safe; renaming/removing them takes the two-part pattern:

1. **Freeform still maps.** If the old word is a useful free-text mention, keep it as an `aliases` entry on whichever attribute it now belongs to (definition-level text→attribute-id resolution — e.g. `curvy` moved from a dead `build.frame` value to `hips.width`'s aliases). This does **not** re-map a stored value; it only keeps authoring text resolving.
2. **Stored rows get swept.** A one-off, idempotent script maps each old stored value to its canonical successor across **every** attribute-value storage site, so no pre-rename row survives to fail validation. The template is `scripts/sweep-renamed-attribute-values.ts`: remaps keyed **by attribute id** (the same word can stay valid on another attribute), covering `characters.profile.attributes`, `personas.profile.attributes`, and `character_chat_state` overlays + conditions. It is deliberately **not** `parseOr`-based — a migration must never drop an element it can't recognize, so unknown-shaped entries pass through and only the `{id,value}` pair is rewritten. Run it once per environment after shipping the rename.

**Deleting an attribute** is the third case: there is no successor value to map to, so the script's `ID_REMOVALS` list makes every swept site *drop* the stored pair instead of rewriting it (a condition keeps its identity — only the dead effect goes). Because the drop is unrecoverable, only list an id whose definition is already gone and whose values the owner has ruled need no backfill. Removal is hygiene, not a correctness gate: every read site already skips an unknown registry id, so an unswept row degrades quietly rather than breaking a turn.

**Re-scoping an attribute onto configured anatomy** is the fifth case, and the one where the successor depends on the row: `chest.size` narrowed from "chest or bust, any gender" to chest build, with `breasts.size` owning the silhouette wherever the breasts region is on. `scripts/sweep-chest-size-anatomy.ts` (`pnpm db:sweep-chest-size [--dry-run]`) reads each row's own body-config — a chat-state row borrows its character's — and per row: with breasts on, an existing `breasts.size` wins and the superseded `chest.size` drops; a lone bust-scale `chest.size` becomes `breasts.size` (`flat → flat`, `slight → nearly_flat`, `modest → modest`, `average → medium`, `full → full`, `very_full → very_large`, provenance kept — the table is `BUST_SCALE_TO_BREAST_SIZE` in `categories/chest.ts`, shared with the forge's conform step); a lone structural `broad` / `barrel` is left verbatim and **reported** rather than invented into a breast size. With breasts off, structural values survive and the removed euphemisms normalize (`modest → slight`, `full → broad`, `very_full → broad`). It never discards the only usable size value, counts every case per site before writing, writes compare-and-set like the backfill, and re-runs safely (reported rows are reported again, unchanged, until authored).

**Adding a persisted-baseline default** (`materializeDefault`) is the fourth case: new creations ground it automatically, and existing bodies get the companion backfill `scripts/backfill-registry-defaults.ts` (`pnpm db:backfill-registry-defaults [--dry-run]`). It fills only the two authoritative full-profile sites (`characters.profile.attributes`, `personas.profile.attributes` — a NULL persona profile is seeded as an attributes-only blob), reports counts by field and site **before** writing, respects each row's own realized-body applicability, and follows the sweep script's never-drop rule (a malformed element passes through verbatim and still blocks its default). Chat overlays, conditions, sim event history, and derived caches are deliberately untouched.
