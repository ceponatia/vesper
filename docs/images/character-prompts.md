# Character prompts

Every character-image render — a library portrait, a portrait variant, a chat
scene, a chat-look anchor, the Image Lab's staged bench — builds the prompt it
sends through one seam,
`apps/web/src/server/images/character-prompt-program.ts`. It owns the whole
semantic path from a lane's realized visual cut to a compiled program: the cast
merge, the world-digest assembly, the operation contract, binding and pack
resolution, reference planning, the prompt budget and the compile.

The layer it compiles through is [prompt-programs.md](prompt-programs.md); this
page states what is true of CHARACTER renders specifically. A lane supplies only
what is genuinely its own — which profile it resolved, which people it draws,
which references it will send, and what job it is asking for — and gets back the
prompt text, any compiled negative, the provenance the row records, and the
reference list it must send.

## Owns / does not own

- **Owns:** the character projection into world facts, the cast, reference
  planning and slot numbering, the reference-anchored identity anchor, the
  per-lane apparent-age and subject-naming policies, and the refusals the seam
  adds to the layer's own.
- **Does not own:** the compile itself, dialects, packs and bindings
  ([prompt-programs.md](prompt-programs.md)); how a cast's per-person cuts are
  produced and folded ([pipelines/scene-subjects.md](pipelines/scene-subjects.md));
  what each lane does with the result (the lane pages under
  [pipelines/](pipelines/README.md)).

## The character projection

Character subjects reach the digest through a two-module seam in
`apps/web/src/contracts/images/`, and the split is an ownership boundary, not a
convenience:

| Layer                          | Owns                                                                                                                                     |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| observer recognition           | the deliberately narrow catalog of distinctive recognizable cues                                                                         |
| attribute registry             | image-description eligibility, class and canonical readable value                                                                        |
| visual state                   | current presentation, camera-visible truth and transient state (body-surface wetness, active conditions, a ruled meter's visible effect) |
| `subject-digest.ts` (scaffold) | vocabulary translation; it adds no truth                                                                                                 |
| `character-adapter.ts`         | render visibility, replacement and completeness over those owners                                                                        |

`projectSubjectDigests` translates the visual digest's classification into
concepts and dispositions, verbatim. `projectCharacterWorldSlices` consumes it
and states what translation alone cannot:

- **A truth fingerprint is provenance, never prompt semantics.** Appearance
  facts arrive carrying their fingerprint as `value`; the adapter answers them
  from the canonical owners — the attribute registry, the located-fact rows, the
  anatomy rows — and never decodes or guesses from a fingerprint. A fact no
  owner can value is suppressed, and a required one lands in `missingRequired`
  so a lane compiled with `refuseOnMissingRequired` fails closed.
- **Apparent age** is stated from the `identity.apparent_age` attribute through
  the image age vocabulary (`imageAgeBandPhrases`), whose floor is an explicit
  adult (owner ruling 2026-07-29): a minor band the registry recognizes states
  nothing — a designed suppression, never a missing anchor — while an absent
  value, or one outside the registry's vocabulary, fails the mandatory age
  segment closed. All of it under the lane's apparent-age policy
  ([§Apparent age per lane](#apparent-age-per-lane)): a lane that omits age
  states none, whatever the band.
- **Exposure** is the adapter's own authoritative `subject.exposure` claims over
  the garment coverage readout, worded by `visual-segments.ts`'s one canonical
  table — in its predicate-fragment inflection, since dialects wrap exposure
  values as `<subject> is <value>` — and gated to the regions the digest's
  framing band can show. Covered regions are silent — silence is the covered
  statement — and a subject with no joined coverage readout fails the mandatory
  exposure closed.
- **An authored absence** re-files its anatomy fact as `subject.absence` — the
  same `morphology` segment kind, a different protection — which takes the
  missing-part exclusions off the negative channel's table; a prosthetic
  additionally tags `morphology.synthetic_surface`.
- **Every emitted value is prompt-ready, and a per-kind renderer decides how.**
  Every value goes through the renderer its own visual-state kind declares
  (`imageCharacterKindPromptDecisions`): a garment record becomes its name, a
  support relation becomes "standing on the floor", a tuck reading becomes a
  clause bound to the garment it belongs to. There is **no structural
  fallback** — an unregistered kind, a value that fails its own schema and a
  reading a renderer deliberately says nothing about all resolve to silence plus
  the record `character.value_unreadable`, and a required one additionally lands
  in `missingRequired`. A kind may instead declare `not_prompt_material` (its
  value is real and is nothing an image prompt can say) or `not_image_eligible`
  (the visual-state registry does not admit it to image selection at all), which
  are decisions rather than gaps. A census test walks the kind registry, so a
  kind added without a decision fails the build instead of reaching a payload as
  flattened structure.
- **Scalar pass-through is a per-kind policy, not an exemption.** A string,
  number or boolean is judged by the same table as a record, so a kind that
  declares either refusal is silent for every value shape. The three appearance
  kinds are the pass-through: their values are answered from the canonical
  owners before they reach the table, so their renderers let that resolver
  output through, and the attribute kind additionally carries the registry's
  phrase record. Every other kind carries a structured visual-state value, and a
  scalar at one of them is a shape its own schema never produced.
- **A rendered value is a clause fragment, in one of two shapes.** Every dialect
  wraps a subject claim with a fixed verb, so the value completes that wrapper
  and is never a sentence, an id or a bare vocabulary token. A whole-subject
  state is a bare participle or adjective ("standing", "blindfolded"); a
  part-scoped state is a `with …` clause naming the garment or body part it is
  about ("with the sweater tucked in"), because the state belongs to the cloth
  rather than to the person and an unbound one describes the wrong thing. A
  garment name the forge stored in Title Case is sentence-cased for mid-sentence
  use, and only when every word of it is an ordinary capitalised word — "T-Shirt"
  and "Levi's 501 Jeans" carry casing that means something.
- **Pronouns come from `identity.gender`.** `female` yields `she_her`, `male`
  yields `he_him`, and every androgynous or nonbinary presentation yields
  `they_them` whichever natal variant it carries — that split exists so a render
  can draw the right underlying build and says nothing about what to call
  somebody. An absent, non-string or unrecognized value yields no set at all, and
  a dialect then names the subject another way rather than guessing
  ([prompt-programs.md](prompt-programs.md) §The world digest). Recognition is
  membership in the registry's own `allowedValues`, never a family prefix:
  attribute values are arbitrary strings, and a malformed one that merely starts
  like a member ("nonbinary_bogus") is degraded data rather than an identity.
- **A garment opaque outer layers fully conceal is withheld** as the designed
  suppression `character.wardrobe.concealed`: a bra under a sweater is wardrobe
  truth and nothing a render can show. The judgment is the wardrobe projection's,
  carried as a semantic tag on the source fact
  ([../contracts/items/visibility.md](../contracts/items/visibility.md) §A worn
  garment nothing lets through). The exposure claims this adapter states over the
  same coverage readout are untouched, and the key never lands in
  `missingRequired`.

### Registry-backed image appearance

Ordinary image description is independent of observer recognition. The
recognition projection remains a small catalog of features useful for noticing
and identifying somebody; broadening it would make common hair, eye, face and
build facts into recognition events. The attribute registry instead marks the
values eligible for image description with `imageAppearance`, and
`projectImageAppearanceAttributes` projects those resolved values without
changing the recognition catalog or creating a lane-owned appearance string.

The metadata divides eligible values by their use in an image:

| Class           | Role                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------- |
| `core`          | stable identity and silhouette description, including the reference-free completeness candidates      |
| `reinforcement` | useful face, skin, hair and body detail when the shot can show it                                     |
| `fine`          | close or full-body detail admitted only at a framing and exposure where it can contribute             |
| `fallback`      | sheet presentation used only while no current hairstyle, grooming, expression or wardrobe owner wins  |

The projector takes the last resolved row for each attribute id and applies the
registry's policy before the adapter sees it:

- attributes with no `imageAppearance` metadata, nonvisual attributes and
  `excludeFromPrompts` definitions are absent;
- realized-body applicability removes stale facts whose anatomy or body plan no
  longer permits them;
- `none` follows the registry's prompt-elision rule, and metadata may omit other
  valid storage values that add no useful image instruction;
- `formatAttribute` supplies the readable label and value, and
  `formatAttributePhrase` the prose form beside it. The source attribute id and
  canonical truth fingerprint remain provenance and never become prompt prose.

An image-eligible attribute that declares an `imageAppearance.phrase`
([../contracts/attributes.md](../contracts/attributes.md) §Appearance phrases)
reaches the world digest as the record `{ text, phrase: { group, role, fragment,
order } }` rather than as "Hair color: dark brown". `text` is the standalone
noun phrase ("dark-brown hair"), which every dialect words through the value
member it already reads; `phrase` is the same fact taken apart — down to where
the fragment sits among its group's pieces — so a prose dialect composes one
clause per feature group from several claims that each keep their own segment,
fitting and provenance. An attribute with no declared phrase carries the label
form. Both paths into a subject's appearance facts — the visual-state resolver
for a selected fact and the registry projection this adapter runs — emit the same
record, so one attribute reads the same however it arrived. The registry owns the
wording and the dialect owns the grammar: no attribute id reaches
`@vesper/image-system`.

A committed hairstyle carries a phrase too. It replaces the sheet's own
`hair.arrangement` and `hair.style`, so the adapter words it as the hair trailer
it replaced — `{ text: "with the hair worn loose", phrase: { group: "hair", role:
"trailer", fragment: "worn loose", order: 0 } }` — and a composing dialect states
it where the sheet's arrangement would have sat, ahead of the length. The `text`
member keeps the `with …` clause shape every other dialect words it through.

The adapter then applies render-specific policy once for every lane. A fact's
inclusive minimum-to-maximum framing range and body location decide whether the
camera can use it; coverage removes hidden surface detail; and full hair
concealment removes both sheet and
current hair facts in favor of the required concealment claim. Full-figure facts
such as categorical height, leg build and hands do not consume a waist-up or
close prompt. Current hairstyle replaces sheet `hair.arrangement` and
`hair.style`, current grooming replaces sheet `presentation.grooming`, and a
current expression, pose or scene direction replaces `face.expression_default`.
An actual wardrobe suppresses the sheet's personal dress style; that style may
guide invention only when no wardrobe owner supplies the outfit.

### Reference-free completeness

Completeness is a property of the actual planned render, not of observer
recognition or character creation. A subject without a valid identity reference
must provide every applicable reference-free core value:

- `identity.apparent_age`, under the lane's age policy, and `identity.gender`;
- `skin.tone`;
- `hair.color` and `hair.length`, unless hair is absent, inapplicable or fully
  concealed;
- `eyes.color`, unless eyes are inapplicable;
- `face.shape`, `build.frame` and `build.weight_presentation`; and
- species and subtype when the realized body is not a plain human.

`identity.heritage`, hair texture, build musculature and categorical height may
reinforce the description but do not satisfy a missing required core value.
A reference-free Portrait Studio base portrait is the one exception for weight
presentation: it states the value when available and does not assume it when
absent. The frame and other required facts still gate the render. An unresolved
required value enters `missingRequired`; a production lane compiled
with `refuseOnMissingRequired` refuses before provider spend instead of drawing
an unspecified person.

A valid required identity reference satisfies the stable-identity completeness
requirement only for the subject it names. It must survive reference planning,
be eligible for identity-preserving use and carry that subject binding; merely
using a model field that accepts an image is not sufficient. Available canonical
appearance values still reinforce the reference in the compiled prompt, while
missing optional sheet values alone do not refuse the render. Reference-carried
identity does not satisfy current morphology, coverage, concealment, required
reference roles or any other fact the image cannot honestly supply.

### Base portrait prose

Qwen Image 2512 and Seedream prose bindings group the selected facts for a
single text-to-image base portrait. They introduce the subject once, then use
resolved pronouns or a neutral subject label. Frame, weight presentation and
musculature remain distinct; shoulder slope and width share one description.
A compatible specific hairstyle replaces redundant generic wording without
adding an appearance fact. Coverage, framing and applicability decide which
facts are available before prose is written. A base portrait never adds
intimate surface details, including when uncovered, and the dedicated
reference-view eligibility rules are separate.

### Chest and bust silhouette

Realized-body applicability chooses one ordinary upper-torso size owner. When
the realized body has no `breasts` region, applicable `chest.size` describes
chest build under normal framing and coverage policy. When that region exists,
it makes `chest.size` inapplicable and `breasts.size` owns the silhouette.
`breasts.size` is the single `ordinarySilhouette` exception: size is the one bust
fact clothing does not hide, so it may be stated through clothing on an ordinary
route. Every other breast attribute — shape, augmentation, fullness, nipples — is
a surface read a garment flattens or covers; each stays on the intimate reveal
path with its exposure rules, so an ordinary prompt gains no surface detail from
this exception.

### Pregnancy silhouette

`build.pregnancy` is a `core`-class registry-backed value gated by
`requiresIntimateRegions: ["vulva"]` ([../contracts/body.md](../contracts/body.md)
§The realized body): a realized body without a `vulva` region never carries the
fact, whatever the character's gender label. Its `imageReveal: "shape"` states
the stage through clothing at `waist_up` framing and wider, unconditionally —
the same read every `"shape"`-tagged value gets, never gated on coverage or
exposure. It carries no `referenceFreeRequired`: an unset value never refuses a
reference-free render, and `none` is elided from every prompt by the standard
elision rule, so an ordinary character states nothing about pregnancy until a
stage is recorded.

The adapter is the ONE owner of character appearance wording.
`scripts/image-appearance-prose.test.ts` fails the build if a production module
under `server/images` turns an attribute into words (`formatAttribute`,
`formatAttributeValue`, `attributeRegistry.byId`) or exports a prose builder by
name beyond the reviewed residue — the identity-free `chat_place` shot and the
composer's own instruction builder, neither of which describes a character from
attributes.

## Ordinary visual identity

Image appearance does not depend on the observer-recognition catalog. The
visual-state snapshot preserves every subject declared by the cut even when no
recognition feature describes them, and the character adapter projects a
separate, explicit image-only vocabulary from resolved sheet attributes. Those
facts never enter narrator selection or visual memory.

- The adapter reads resolved current values first, then applicable species or
  registry defaults. It skips nonvisual and `excludeFromPrompts` fields, values
  whose body location is absent, prompt-elided `none` values, concealed hair,
  covered skin detail and detail outside the camera frame.
- Current hairstyle and grooming facts supersede sheet fallbacks. A neutral
  standalone portrait may use the sheet's default expression; other lanes do
  not.
- An ordinary prompt carries only the applicable chest silhouette owner:
  `chest.size` for a body without breasts or `breasts.size` for a body with
  breasts. The latter is the single clothed-silhouette intimate exception;
  every other intimate attribute stays on the consent- and exposure-gated
  reveal path.
- A reference-free portrait requires apparent age, gender, skin tone, visible
  hair color and length, eye color, face shape, frame and weight presentation,
  plus species or subtype for a non-human subject. Missing applicable facts
  refuse before provider spend. A sent subject-bound identity reference
  satisfies stable identity completeness while current mutable sheet facts may
  still guide the edit.

The compiler receives the exact subject refs the caller resolved and refuses
when the digest loses or adds one. Subject integrity is therefore
checked before dialect wording or provider spend.

## Apparent age per lane

Whether a compiled prompt states its subjects' apparent age is the lane's
policy, decided once in the seam (`CHARACTER_LANE_APPARENT_AGE`, keyed by lane
and settable by no caller) and applied by the adapter
(`CharacterWorldSlicesInput.apparentAge`) for every subject of the render:

| Lane                       | Policy  | Why                                                         |
| -------------------------- | ------- | ----------------------------------------------------------- |
| avatar, variant, chat look | `state` | the text anchor is authoritative beside the portrait        |
| scene                      | `omit`  | the cast inherit visible age from their identity references |

- **`state`** is the projection above, floor and all: an adult band becomes the
  required `subject.apparent_age` claim
  ([pipelines/avatars.md](pipelines/avatars.md) §Apparent age).
- **`omit`** withholds every subject's anchor ahead of the band, on both anchor
  paths — the one the adapter synthesizes from the sheet and a projected
  age fact — as the designed suppression `character.apparent_age.omitted`.
  `missingRequired` never names the key, so an omitted age cannot refuse a
  `refuseOnMissingRequired` rung; the cut, the coverage and every other anchor
  compile exactly as they do under `state`. A scene prompt therefore carries no
  age sentence for anyone, on every rung of its chain
  ([pipelines/scene-subjects.md](pipelines/scene-subjects.md) §Identity anchors
  and the setting).

## Naming a subject per lane

Whether a compiled prompt offers the dialect a subject's display name is the
lane's policy too, decided in the same seam and settable by no caller
(`CHARACTER_LANE_SUBJECT_NAMING`):

| Lane                       | Policy              | Why                                                     |
| -------------------------- | ------------------- | ------------------------------------------------------- |
| avatar, variant, chat look | `label`             | the render is OF somebody the prompt has to talk about  |
| scene                      | `reference_binding` | the cast arrive bound to images that identify them      |

For scene edits, the compiler binds only the references that it sends, one role
per image and one cast member per likeness. It does not restate appearance facts
a current likeness reference already supplies to a supported dialect, and it
keeps text for changed appearance and for subjects without a usable reference.
Live clothing, action, setting, and framing are separate from likeness. See
[scene images](pipelines/scene-images.md#step-2--the-render) for precedence and
the manual pose path.

- The policy applies **only to a subject some required identity reference in the
  planned send list actually shows** — the same predicate the identity anchor is
  synthesized under. A cast member with no reference of their own, which is the
  single-reference rung's bystander and the bare-prompt rung's whole cast, has no
  image to be introduced by, so they keep their name and the prompt can still
  tell them apart.
- Under `reference_binding` no label for that subject reaches the digest and the
  dialect introduces them by the image that shows them instead, because on the
  fictional-celebrity workflow a display name is a real person's name standing
  beside a photograph of somebody else — a competing identity cue in the same
  prompt as the reference it contradicts, repeated once per claim. Only the
  digest loses it: the cut's own name is untouched, and diagnostics, refusals and
  provenance still read it.
- How a label-less subject is then worded is the dialect's
  ([../image-models/models/qwen-image-edit-2511.md](../image-models/models/qwen-image-edit-2511.md)
  §How this dialect names a person).

## Hair the headwear conceals

A cut carries the subject's resolved hair-occlusion band beside its coverage
readout (`CharacterPromptSubjectCut.hairOcclusion`;
[../contracts/items/README.md](../contracts/items/README.md) §Hair occlusion
owns the band and its resolution). The seam hands it to the projection with the
other canonical owners (`CharacterSubjectSources.hairOcclusion`), and the
adapter — never a lane, never a route — applies the one image consequence:

- **At `full`, no authored hair fact reaches the digest.** Every selected fact
  that describes the hair is withheld as a designed suppression
  (`character.hair.concealed`): the `hair.*` attributes, the current hairstyle
  presentation, and any other fact at the `hair` body locus. The test is
  structural — the attribute registry's body location, the presentation kind
  id, the locus — never a match on value words. A withheld hair fact is not a
  lost anchor; `missingRequired` never names one.
- **In their place the subject states one required fact**,
  `subject.hair_concealment`: the hair is fully covered by the headwear and
  none of it is visible. It is `required_visual` and filed in the `wardrobe`
  segment kind, beside the garment that causes it and unfittable by kind, so no
  budget squeeze can drop the statement while the authored hair stays withheld
  ([prompt-programs.md](prompt-programs.md) §Concepts). It is the one required
  fact an edit's **derived preserve set never names**
  ([§Identity on a reference-anchored render](#identity-on-a-reference-anchored-render)):
  a preserve entry says a fact of the SOURCE survives the change, and the
  concealment is a fact about this render's own wardrobe, so "keep the hair
  concealment unchanged from the source" asks to carry over a concealment a
  bare-headed anchor does not have — and reads, on an instruction editor, as
  "keep the hair" beside the sentence that just said none is visible. The claim's
  own sentence is the instruction. Each dialect words it in
  its own register with the same meaning — the prose families
  "`<Name>`'s hair is fully covered by the headwear; no hair is visible.", the
  tag family "`<Name>` hair fully covered by headwear, no visible hair". The Qwen
  edit dialect takes the possessive from the subject's own voice, so a scene that
  withheld the display name says "Her hair is fully covered …" rather than naming
  a person its other sentences refer to by pronoun.
- **At `none` and `partial` nothing changes.** Some hair remains visible, so
  the authored facts stand exactly as visual state selected them, and no
  concealment fact is stated. The two bands stay distinct values even though
  this consumer treats them alike.

## A cast of more than one

Visual state commits one cut per PERSON, and the assembly takes one digest
carrying N subjects, so the seam folds the cuts into one before anything
describes them. The fold's own laws — what it keeps, what it refuses and why
scope is not one of those refusals — are
[scene-subjects.md](pipelines/scene-subjects.md)'s.

**Each identity reference names its own subject.** A reference carries the cast
member it depicts, so an ensemble prompt binds each face to the right person; a
seam that anchored every identity image to one subject would be asserting that
both photographs show the same woman.

## Reference planning and numbering

The seam plans the references itself and compiles the dialect's slots against
the plan, never against the caller's list — planning drops roles the profile
disallows, binds control roles to their own provider fields, and reorders
required references ahead of optional ones, so a program built from the caller's
array names an image the payload sends somewhere else. The planned send list
travels back to the caller for exactly that reason.

On a dialect that numbers its slots, planning that moves a sent reference out of
the position the caller's order gave it **refuses**. It is a tripwire rather than
a bug detector: the prompt is numbered from the plan, the chat scene sends the
planned list itself, and every other lane hands the renderer the list it handed
this seam, which the same planner reduces to the same order — so slot N is the
image received at N by construction. The refusal guards the moment a lane's own
order stops agreeing with its profile's policy, and fires before spend rather
than after a plausible image of the wrong composition is saved. A dialect that
names references by role, or names none, cannot misname a slot it never asserts.

A **`body`** reference — a full-body image of a cast member, for the body alone — reaches only a
dialect that declares it words the role (`bindsBodyReferences`); on any other the seam drops it
before planning. The seam hands back every offered reference the send list leaves out with its
reason (`droppedReferences`: the policy, a role cap, the model's capacity, or `dialect_unbound`),
so a lane can say which of its optional images went missing. A body image is never an identity
reference: it plays no part in the identity anchor, the naming policy or the reference-authority
selection below, so it never withholds a text attribute
([pipelines/body-reference-images.md](pipelines/body-reference-images.md) §The role binding).

## Identity on a reference-anchored render

An edit lane's stable identity comes from the reference image. Inherent sheet
descriptors are withheld because describing the face back invites the model to
repaint what it should copy; mutable current appearance may still state a real
change such as a haircut or weight change. Saying nothing about identity and
letting it change are opposite instructions, and a dialect emits its identity
lock from a `subject.identity` claim. A subject named by a required identity
reference therefore carries an identity anchor in the digest: a model-neutral
fact stating that this subject is the person in the reference.

The anchor is required, so no budget squeeze can trade a likeness for optional
detail, and it is synthesized only where a required identity reference actually
names the subject — an anchor with no anchor point would be a claim the payload
cannot support. A subject whose projection already states identity keeps its own
facts and gains nothing, so a describe-the-face lane cannot lock twice.

**The lock wording belongs to the dialect, never to the digest.** The digest
states what is true and each endpoint decides how it says so; zero references
lock nothing, because there is no image to lock an identity to. The prose family
emits its provider-neutral sentence. The Qwen edit dialect merges the lock into
the one sentence that binds the subject to its numbered image, and chooses that
sentence's form by **the number of PEOPLE the identity slots show, never the
number of slots**: a reference view enters the send list as a second identity
slot for the same character
([pipelines/reference-views.md](pipelines/reference-views.md)), so a form counted
over slots called one woman two people and asked the prompt to keep "each
person's" face. Three forms follow, and so do three preserve clauses — one
person in one image, one person in several, and several people. A cast member the
payload carries no image of is bound to nothing and gets a sentence of their own
saying they have no reference and are described below, so the single-reference
rung's bystander is never covered by a promise about "their own image"; the
anchored person is then told what they are in the picture rather than that they
are its sole subject. The exported
`QWEN_2511_SINGLE_REFERENCE_IDENTITY_LOCK`,
`QWEN_2511_GROUPED_REFERENCE_IDENTITY_LOCK` and
`QWEN_2511_MULTI_REFERENCE_IDENTITY_LOCK` are those sentences' preserve clauses
rather than whole sentences, and no clause contains another, so a reader can
assert which binding a render chose
([../image-models/models/qwen-image-edit-2511.md](../image-models/models/qwen-image-edit-2511.md)
§Numbered-reference instruction policy). Several images of one person cannot be
asked for "exactly as shown", so the grouped clause asks for consistency ACROSS
them. Prompt-program dialects own the wording, so a prompt
reaches the provider exactly as it was compiled and hashed.

**`civitai/qwen-image-2.1`'s dialect locks the same way, with a narrower
repertoire.** Unlike the Qwen edit dialect, it does NOT merge the lock into its
numbered reference sentence: the "Image N shows …" introduction
(`operation.reference_role`) and the preserve clause (`subject.identity`) are
two independent claims rendering two independent sentences, since no
2.1-specific evidence yet justifies fusing them the way 2511's own trials
justified fusing its binding. It preserves the same set — face, skin tone and
apparent age, leaving hair, build, wardrobe and pose to the text — but speaks
only the single- and grouped-reference forms: it carries none of the
several-people FUSED cast binding the Qwen edit dialect's third form exists
for — `variant-standard` is single-subject, but `scene-standard` is not always
(an ensemble chat scene carries more than one identity-anchored cast member),
so each subject's lock is still its own independent sentence rather than one
clause naming "each person". What keeps an ensemble render legible is naming,
not binding: a cast member the scene naming policy left unlabelled (bound to a
reference rather than named) is called "the person in Image N" — their own
identity slot's number — in the lock and in every later claim about them,
never the shared `"the subject"` placeholder two such subjects would otherwise
carry alike. It also declares no reference-authority aspects of its own in
`CHARACTER_REFERENCE_AUTHORITY_BY_DIALECT` (below), unlike the Qwen edit
dialect's declared set — no 2.1 trial has evidenced that an optional
appearance fact is redundant beside its reference yet, so its subjects'
optional appearance detail compiles exactly as every other undeclared
dialect's does. When the payload also carries `body` slots of the subject, the
lock still counts identity slots alone and names the body images as the
build's second source beside the text ("…build follows that description and
Image 3"), never as a source of the face.

**A `hidden` face visibility drops "face" from this dialect's lock** (#669):
where a back reference view's identity images, or any `away`-oriented scene
shot on this model, cannot show the face at all, the lock asks the identity
images for skin tone and apparent age only and states positively that the
face stays hidden for this shot, rather than asking the model to preserve a
face the shot cannot show — the same contradiction that, left uncorrected,
resolves by rotating the subject back toward the camera (see below, "A face
the shot cannot show adapts the lock"). `partial` visibility is unaffected
and keeps the full lock.

**What a lock preserves is that dialect's own set.** The prose family's measured
sentence names face, hair colour and style, skin tone, body proportions and
apparent age. The Qwen edit dialect's names face, skin tone and apparent age
alone and leaves hair, build, wardrobe and pose to the text — on an instruction
editor those are the facts the prompt states and the render is asked to change,
and a preserve clause claiming them leaves every later hair or build sentence
ambiguous between a reminder and an override.

**The lock's own preserve set is also what makes an optional reinforcement of
the same fact redundant** — reference authority is
OPERATION-SPECIFIC, never "a subject-bound reference replaces all stable
appearance text". The character seam runs one request-aware selection step,
after reference planning and before the digest compiles: for a subject a
required identity reference actually names, an OPTIONAL `subject.appearance`
fact sourced from the attribute registry ([§Registry-backed image
appearance](#registry-backed-image-appearance)) is omitted when its ASPECT is
one the resolved dialect declares its reference authoritative for. The aspect
vocabulary is closed and small — `face`, `hair`, `skin_tone`, `build`,
`apparent_age` — and each `subject.appearance` fact's aspect is derived from
the attribute registry's own category, never a hand list of attribute ids in
the seam. The Qwen edit dialect declares `face`, `skin_tone` and
`apparent_age` (`QWEN_2511_REFERENCE_AUTHORITY_ASPECTS`,
`server/images/packs-qwen-2511.ts`) — the exact set its lock preserves above —
so a reference-anchored render states an oval or heart-shaped face shape and a
brown or ashen skin tone nowhere in text, while hair, build, wardrobe and pose
stay exactly as reinforced as they were before this policy existed, matching
what the lock leaves to the text. `apparent_age` is declared for headroom: no
`subject.appearance` fact carries it today, because the apparent-age anchor is
a separate concept a lane's own text-authoritative policy already owns
([§Apparent age per lane](#apparent-age-per-lane)), so this policy has nothing
to omit there yet. A dialect this table does not name declares no aspect
authoritative, so its subjects compile exactly as they always have.

This is selection, never fitting: it decides whether a fact is useful for THIS
request, before the existing budget fitter separately decides which useful
optional facts fit, and neither step bypasses the other — no new
character-count limiter, and every required fact, the identity anchor,
exposure, morphology, current state, wardrobe, pose and the requested change
itself are untouched by construction. A subject with no required identity
reference is untouched too, and several references of one subject are one
entry in the anchored set and cost one pass, never several. The omission is
recorded as a suppression under its own reason,
`character.appearance.reference_redundant`
(`IMAGE_CHARACTER_APPEARANCE_REFERENCE_REDUNDANT`), distinguishable from the
projection's own `out_of_frame`/`hidden`/`replaced` judgments — decided before
this policy ever runs, on a fact that therefore never reaches it to reconsider
— and from a fitter's drop, decided after. A mixed ensemble decides separately
per subject: a cast member with a reference gets this treatment, one with none
keeps the full reference-free description a render of them still needs.

**How much a reference is authoritative for follows WHEN it was drawn.** The
split above is the honest answer for a photograph of unknown age; it is the
wrong one for a reference minted from the very appearance the render is
drawing, which already carries that hair and that build pixel-perfect, and on an
instruction editor restating them is a request to repaint surfaces the model
should be copying. So the reference's own provenance decides, through an
**appearance revision**: a digest over the registry-backed image-appearance
attributes ([§Registry-backed image
appearance](#registry-backed-image-appearance)) of one resolved appearance,
carrying a family prefix that says which input set it was taken over.

- **A render stamps its own output with the appearance it DREW.** The seam
  records the revision of each compiled cut on the image row's meta
  (`appearanceRevisions`, keyed by subject ref), and every character lane
  already merges the program's meta onto the row it reserves — so the avatar,
  the variant, the chat look and the reference view are stamped by the one seam
  that compiled them. The stamp always describes the picture, never the
  character's appearance at some later moment: a row stamped from a later read
  would claim a portrait shows a haircut it predates, which is the failure this
  contract exists to prevent. It is **forward-only** — nothing backfills a
  picture nobody can re-derive the cut for.
- **The stamp records what the render was ASKED to draw, not a measurement of
  its pixels.** A chat look and a reference view are themselves edits of an
  older portrait, so a look minted while that portrait was out of date is
  stamped with the appearance its prompt stated — which is the appearance the
  edit was instructed to produce, since a stale anchor leaves hair and build
  text-authoritative for exactly that render. Nothing inspects the output image,
  and no digest could: the stamp is the honest record of the cut, and a render
  that disobeyed its own prompt is a model-fidelity question rather than a
  provenance one.
- **The lanes read the stamp off the image they are sending.** A chat-look
  anchor takes it from the look row, a pack candidate from the accepted portrait
  the pack was derived from (every role in one pack shows the same person at the
  same moment, so the face crop — which is cut locally and renders nothing —
  carries the portrait's answer), a reference view from its own asset row. No
  table keeps a second copy: a copy is written at copy time, and that is exactly
  how a stamp comes to describe an appearance its picture never had.
- **The compile compares, per reference.** The seam digests the cut it is
  drawing and compares it with each identity slot's stamp, giving
  `matches` · `differs` · `unknown`. A subject's verdict is the **weakest** of
  their own slots: two photographs of one person are two claims about when she
  was taken, and the fresher one may not speak for the other.
- **`matches` widens the authority set.** That subject's optional
  registry-sourced hair and build facts are omitted as reference-redundant under
  the same reason the aspect policy above uses, and the dialect asks for the
  wider preserve set.
- **A covered head is never `matches`.** A subject at the `full` hair-occlusion
  band ([§Hair the headwear conceals](#hair-the-headwear-conceals)) is downgraded
  to `unknown` before the verdict is spent. The revision digests attributes and
  the occlusion comes from the wardrobe this render draws, so a character whose
  appearance has not moved reads `matches` while wearing a hijab — and the wider
  clause would then ask for her hair "exactly as shown" in the same prompt as the
  sentence saying no hair is visible, over text the selection has already
  withheld. `unknown` rather than `differs`, because nothing about her appearance
  has changed and there is nothing to announce: the band compiles the ordinary
  lock and the concealment sentence, exactly as it did before this contract.
- **`differs` changes nothing about the text and adds one sentence.** Today's
  split stands — hair and build are stated exactly as they were — and the
  dialect says that the appearance has moved since that image and the prompt's
  description is what to follow. **A digest cannot name which fact moved**, only
  that something did, so no lane compiles "change her hair from X to Y": naming
  the moved fact would need a stored projection of the appearance beside every
  reference rather than a digest of it.
- **`unknown` is today's split with no extra sentence**, and it is what an
  absent stamp, an uploaded portrait and a stamp from another revision family
  all read as. A cross-family comparison is refused rather than reported as a
  change, so revising the input set degrades old stamps instead of announcing
  that every character just changed appearance.

**The revision covers the whole registry-backed appearance, not hair and build
alone.** `matches` is the verdict that DELETES text, so it is the one that has
to be hard to earn: a digest over everything says `matches` only when nothing
about the appearance has moved, and any drift at all falls back to `differs`,
which is the behaviour the split already had plus a sentence. A narrower digest
would earn `matches` more often and therefore be wrong more often, and being
wrong there means a render with no description of a person's hair at all.

**Each dialect declares both of its sets, and only the Qwen edit dialect has a
second one.** `QWEN_2511_REFERENCE_AUTHORITY_ASPECTS` is the set above;
`QWEN_2511_CURRENT_LOOK_AUTHORITY_ASPECTS` adds `hair` and `build` to it
(`server/images/packs-qwen-2511.ts`). Neither is derived from the other, so a
dialect that has not reviewed the wider contract cannot inherit it, and a
dialect that declares no authority — the prose family, the tag family —
compiles every subject exactly as it always has whatever the stamps say. The
wider preserve clauses are exported beside the three ordinary ones
(`QWEN_2511_SINGLE_REFERENCE_CURRENT_LOOK_LOCK`,
`QWEN_2511_GROUPED_REFERENCE_CURRENT_LOOK_LOCK`,
`QWEN_2511_MULTI_REFERENCE_CURRENT_LOOK_LOCK`), no clause contains another, and
the `differs` correction is its own sentence after the lock
(`QWEN_2511_APPEARANCE_MOVED_NOTICE`) rather than a variant of it. The
several-people lock is one clause for the whole cast, so it takes the wider set
only when every person in the picture is bound to a current reference. The
seam that builds this dialect's digest (`character-prompt-program.ts`) reads
that identical rule before it drops a subject's optional hair and build text,
so a subject whose own reference is current keeps that text stated whenever a
castmate's reference leaves the cast-wide lock at its ordinary, narrower set.
Each compiled slot's verdict is recorded on the program provenance's
`references` entry, which is what lets a finished render explain why it said
nothing about hair.

**No lock asks the reference to restore hair the headwear hides.** A subject at
the `full` hair-occlusion band carries a `subject.hair_concealment` claim
([§Hair the headwear conceals](#hair-the-headwear-conceals)), and a dialect reads
the band from that claim in the set it already renders — no second channel
carries it. The prose family then ships its hair-free spelling
(`PROSE_FAMILY_IDENTITY_LOCK_HAIR_CONCEALED`), with every other cue exactly as
the measured lock states it. That rule is conservative on purpose: the sentence
is one lock for the whole cast, so one covered person drops the clause for
everyone — a lock that kept "hair" would tell the model to paint that person's
reference hair back over the hijab, and the uncovered rest of the cast still
carry their hair in their references. The Qwen edit dialect needs no variant,
because hair is in none of the preserve clauses a covered head can reach — its
`…_HAIR_CONCEALED` names are byte-identical deprecated aliases, and the one
clause of its that does name hair is the current-appearance lock, which the
`full` band is downgraded out of before it can be chosen
([§Identity on a reference-anchored render](#identity-on-a-reference-anchored-render)).
At `none` and `partial` every measured lock ships untouched.

**A face the shot cannot show adapts the lock, in a sentence of its own and
never inside the lock string.** The lock says preserve the exact face, and on a
back-turned or profile shot that pulls against the composition: the cheapest way
for a model to prove it preserved a face is to show that face, so the subject
gets rotated back to the lens. A `subject.face_visibility` claim states what the
shot can show, and each dialect words it separately — what to preserve when the
face is not the evidence, and that the turn is not on the table. It is filed in
the `identity` segment kind at a priority strictly below the lock's, so it
**follows the lock within the identity band and never precedes it**, and it is as
unfittable as the lock it corrects: an adaptation a budget squeeze dropped while
the lock survived would leave exactly the failure it exists to end. Whether the
two end up adjacent is the dialect's: one that emits a sentence per claim may
let another subject's identity claim fall between them, while one that groups its
binding band writes the adaptation immediately after the sentence it corrects.

**`civitai/qwen-image-2.1` speaks its own sentence for `hidden`, never the
shared family's "do not rotate" wording** (#669). The shared sentence above
closes with a negation — "do not rotate {name} to face the camera" — which
anchors on the very turn it forbids, and which reads oddly beside this
dialect's own reference-view registry entry
([pipelines/reference-views.md](pipelines/reference-views.md) §What a view
depicts), itself rewritten positive for the same reason. So this dialect's
`hidden` sentence states the geometry the shot DOES show instead: the subject
faces directly away, with only the back of the head — and the hair, unless a
`subject.hair_concealment` claim says it is fully covered — visible, and the
build and skin tone, plus hair color and style when it is not concealed, are
kept exactly from the reference when one is in the payload. `partial`
visibility is untouched and still compiles the shared family's sentence
unchanged. The same rule governs an ordinary chat scene shot from behind on
this model, not only a reference view — the adaptation is keyed on face
visibility, not on which caller asked for the render.

**The preservation set is anchored per subject, never per payload.** "Preserve
… exactly from the reference" is said only where an identity reference for
*that* subject is in the send list. A render can carry one person's identity
image and not another's — the scene ladder's single-reference rung is exactly
that shape, and its focal is chosen independently of which reference survived —
and anchoring on the mere presence of references would tell the model to copy
one character's hair, build and skin tone from a photograph of somebody else.
Which shots carry an adaptation at all is the scene lane's
([pipelines/scene-framing.md](pipelines/scene-framing.md) §The camera).

**Covered hair leaves the adaptation's preserve list, per subject.** For a
subject whose own `subject.hair_concealment` claim is in the set, the prose
family's sentence drops "hair color and style" (the tag family drops "hair") and
keeps every other word — the visible features, build and skin tone, the anchor,
and the "do not rotate … to face the camera" clause byte for byte. Decided per
subject rather than per cast, because the sentence is per subject: a covered
focal beside a bare-headed bystander adapts only the focal's list. At `none` and
`partial` the measured wording is unchanged. The Qwen edit dialect's adaptation
names no hair in either band, so it takes no per-subject edit.

## Intimate anatomy on a permitting route

A committed cut never carries intimate anatomy: the visual-state image selection keeps its
consent gate shut in every lane. A lane whose route permits it — the chat scene's uncensored
reference-edit rungs, the staged-scene bench, and the portrait studio's `nsfw test` variant on
a successfully resolved intimate route, with or without its LoRA — passes `intimateReveal` to the
seam, which projects each cut's exposed intimate anatomy as optional `subject.intimate_anatomy`
facts beside the digest (`contracts/images/subject-reveal.ts`): silhouette through clothing, surface detail when
the region reads bare, untagged anatomy when its region is exposed, sensory never. The facts
are the route's, sourced `images.subject_reveal`. After merging them with ordinary appearance
facts, the assembly filters front-facing intimate anatomy against the resolved camera angle.
An `away` body states no breast, vulva, penis or testicle descriptors, including the ordinary
bust silhouette. A glance back keeps the torso facing away. Front, three-quarter, profile and
unspecified angles retain the coverage and applicability rules. This filter preserves wardrobe,
accessory, exposure and identity facts, opts in no anal/perineal detail, and records each omission
as `images.subject_anatomy_out_of_view`. Lane camera overrides and silence apply before this
filter, so all dialects receive the same visible facts.

A lane that passes nothing compiles the cut alone, with the same camera filter: the portrait, ordinary variant
and chat-look lanes ([pipelines/scene-subjects.md](pipelines/scene-subjects.md) §Subject body
reveal, [pipelines/portrait-variants.md](pipelines/portrait-variants.md) §The `nsfw test`
anatomy bench).

Every dialect words these facts and the `subject.exposure` facts beside them —
and, on every endpoint but one, nothing more. `civitai/qwen-image-2.1` carries
no anatomy LoRA, so its dialect additionally states nudity in so many words
once the computed exposure is fully bare — on a route that passes
`intimateReveal`, and only there: the seam hands that same decision to the
compile as `intimatePermitted`, and bare coverage on any other route states the
exposure facts alone
([prompt-programs.md §Families](prompt-programs.md#families)).

## Refusals the seam adds

Beyond the layer's own refusals, four belong to this seam. All happen
before provider spend.

| Code                                          | Cause                                                   |
| --------------------------------------------- | ------------------------------------------------------- |
| `image_prompt_program.non_adult_exposed`      | a non-adult subject would be drawn chest or groin bare  |
| `image_prompt_program.pack_missing`           | a bound pack version is not registered                  |
| `image_prompt_program.references_renumbered`  | planning moves a slot a numbering dialect names         |
| `visual_state.digest.cast_*`                  | the cast could not be folded into one digest            |

**No non-adult is drawn undressed, on any lane or model** (owner ruling 2026-10-01).
`non_adult_exposed` is decided first, ahead of the binding, by
`characterPromptNonAdultExposureRefusal`: a subject whose resolved attributes fail
`imageAgeAllowsIntimate` (the reference-view plan's adult floor) and whose coverage
reads `intimateRegionsBare` — the torso or the pelvis `bare`; `sheer`, legs and feet
do not count — refuses the compile. Exposure facts are stated on every route, so
closing the intimate route alone cannot keep "is bare" out of such a prompt; refusing
is the one answer that cannot leak, where drawing the state dressed would be a prompt
that lies about the cut. A covered non-adult and every adult compile as before. The
refusal's text names the fix: an outfit covering both — a saved outfit, for a
portrait, variant or reference view.

A refusal is never a fall-back to a second prompt system: a binding that resolved
and then failed to compile is a fault on a lane that IS bound, and rendering
something reasonable instead hides it behind an acceptable-looking image.

The seam answers one of three ways, and `unbound` is deliberately a third answer
rather than a refusal:

| Answer     | Meaning                                                                      |
| ---------- | ---------------------------------------------------------------------------- |
| `compiled` | a program for this render — the lane sends exactly its prompt and references |
| `refused`  | a configuration or compile fault on a lane that IS bound                     |
| `unbound`  | no `active` binding row for this model, task and profile key                 |

`unbound` is the honest "no row": the binding table is where a lane's words are
authorized, so an endpoint missing from it is one the lane may not speak for,
and `characterPromptUnboundRefusal` names the three coordinates an operator has
to add a row for. It never degrades to a different prompt.

Each lane fails in its own shape and names its own codes on its page. The
reserving lanes — avatar, variant — fail the row before any provider call,
whether the cut would not assemble, the program refused, or the model is
unbound. The chat-look mint leaves no row at all, because it re-fires on every
outfit change and would otherwise accumulate one failed row per change. The
scene lane's chain is several renders of one scene, so a refused or unbound
rung is dropped and the row fails only when no rung survives
([pipelines/scene-images.md](pipelines/scene-images.md)) — a handoff to the next
rung, never a handoff to another prompt. The staged bench settles its row under
the program's own code, or `image_prompt_program.unbound`
([../image-lab/staged-scene.md](../image-lab/staged-scene.md)).
