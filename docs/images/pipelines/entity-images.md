# Entity images

Library items and locations each carry one finished image (their `imageId` column). It can be
generated from the entity's own fields; items can also use an uploaded photo directly. An item can also store one private reference photo in its **Image** tab.
There are no character-style variants or separate reference photos for locations.

## Item reference photo

For clothing, objects and containers, upload, preview, replace or remove a photo from the item's
**Image** tab. The photo stays private in Vesper, including when the item is shared or duplicated.
Saving a photo does not generate or publish anything. Choose **Use as item image** to set it as
the library image without a model call. This publishes a separate copy of the stored photo
under the item's usual image visibility rules; the private reference stays available for
generation. Choose **Generate from reference** to send the source to the configured Item Art
model. The prompt asks it to isolate the named item on a plain background and preserve
recognizable details instead of redesigning it.

If the selected Item Art model cannot take a photo, choose a compatible default or remove the photo
and generate from text. Vesper refuses an unreadable or changed photo rather than leaving it out.
Replacing or removing a photo does not cancel an already-started job or change the finished library
image. A failed render or one that was already queued when a newer image was chosen cannot
replace the current library image. Bulk generation still uses the item's text only, even when
a photo is saved. Item photos do not feed outfit, character or scene
renders.

`generateEntityImage({ entityKind, entityId, userId })` (`server/images/entity.ts`) compiles the
prompt, creates a `kind: "entity"` asset, generates (with the demo monogram fallback), and on
success sets the row's `imageId` and reclaims eligible older finished-image attempts for that entity — a
regenerate replaces the old one, one image per entity, no orphans.

## Wiro profiles and recovery

Use Settings → Image Models → Profiles to add **Item art** or **Location art**
to a compatible reviewed Wiro endpoint. Select the enabled profile in
**Defaults**; this does not change the other task. The same Item Art default handles text or an
explicit photo when its endpoint can send the required reference. Location art remains text-only.
Both keep their task's own aspect.
An interrupted render with a recoverable receipt reads the original provider
output when retried. Vesper does not submit another request while the prior
submission is unconfirmed. A recovered image cannot overwrite a newer library
choice, and provider file cleanup waits for a readable stored image linked to
the entity.

## The prompt is compiled, not written

`buildEntityPromptProgram` (`server/images/entity-prompt-program.ts`) reads the row, projects it
into an immutable world digest through `contracts/images/entity-digest.ts`, and compiles that
digest through `@vesper/image-system`'s prompt-program pipeline against the profile's bound dialect
and prompt packs — see [../prompt-programs.md](../prompt-programs.md).

The projection makes the shot decisions as **facts**:

- an item's `kind` chooses its presentation — clothing hangs in its own shape and the clause
  names no support, objects and containers are isolated on a seamless surface;
- a location's `scale` chooses its view — `open` or `expanse` gives an outdoor landscape,
  otherwise an architectural interior; and
- both operations assert **zero subjects**, which is what puts "no people" in the prompt and
  switches off every anatomy, hand, skin and single-subject negative block.

Aspect is 1:1 for items and 3:2 for locations. Exclusions — accidental lettering, watermarks,
cluttered background, wrong medium — live in the negative pack, not in the positive prose, so
the collision linter can drop one when a world fact contradicts it (an item whose marking must
be legible keeps its lettering). The compiled program's provenance lands on the image row under
`meta.promptProgram` and `meta.worldState`.

A lane whose resolved model has **no bound prompt program refuses**: the image row is marked
failed with the reason, rather than falling back to a generic paragraph. Every source field an
entity carries has a recorded projection disposition
(`contracts/images/world-projection.ts`), and a test fails when a new column or definition
member has none.

## Triggering

`POST /api/{items,locations}/:id/image` runs a background `entity_image` job, so it survives
navigation. The editor's **Image** tab polls `GET /api/{items,locations}/:id/image` (latest row)
until it leaves `pending`, shows the result with click-to-enlarge, and offers Regenerate. Entity
deletion drops these via `deleteEntityImages`.

The library pages also carry a **Generate images** button. `POST /api/{items,locations}/images`
takes the ids the client sends — those visible under the active type/search filter, so the Items
library's All/Clothing/Object/Container buckets scope the batch — intersects them with the
owner's still-missing entities (`missingEntityImageIds`), and runs `generateEntityImagesBatch`:
parallel batches of `ENTITY_IMAGE_BATCH_SIZE` (5), one failure never aborting the rest, in a
background job. The grid polls so images appear as they land. The button opens a confirm dialog
naming how many images the batch covers; entities that already have an image are skipped.
