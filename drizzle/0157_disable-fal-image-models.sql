-- Retire Fal's Qwen Image 3 endpoints from every selectable image surface.
--
-- The model rows remain as provenance for any existing image and run records.
-- Their mechanical capabilities remain intact as historical provider evidence;
-- clearing the three legacy surface toggles and disabling every child profile
-- makes them ineligible for task resolution. Application code independently
-- rejects Fal provider rows so an operator cannot reactivate one after this
-- one-time data migration.
--
-- Qwen Image 2512's built-in portrait-standard profile was the portrait default
-- before Fal replaced it. Migration 0135 cleared only its default flag, leaving
-- both the profile and parent model enabled and eligible. Promote that exact row
-- only when it remains enabled and eligible and no enabled portrait default
-- survives. This restores the seeded state without overriding an operator's
-- non-Fal replacement or re-enabling a profile the operator disabled.
--
-- Data only: no table shape changes, so there is no schema snapshot.

UPDATE "image_model_profiles" AS profile
SET
  "enabled" = false,
  "is_default" = false,
  "updated_at" = now()
FROM "image_models" AS model
WHERE profile."image_model_id" = model."id"
  AND model."slug" IN (
    'alibaba/qwen-image-3/text-to-image',
    'alibaba/qwen-image-3/edit'
  )
  AND (profile."enabled" OR profile."is_default");
--> statement-breakpoint

UPDATE "image_models"
SET
  "for_portrait" = false,
  "for_variant" = false,
  "for_scene" = false,
  "updated_at" = now()
WHERE "slug" IN (
    'alibaba/qwen-image-3/text-to-image',
    'alibaba/qwen-image-3/edit'
  )
  AND ("for_portrait" OR "for_variant" OR "for_scene");
--> statement-breakpoint

UPDATE "image_model_profiles" AS profile
SET
  "is_default" = true,
  "updated_at" = now()
FROM "image_models" AS model
WHERE profile."id" = 'imgprf2512portraitaaaaaa'
  AND profile."image_model_id" = 'imgmdlqwen2512aaaaaaaaaa'
  AND profile."image_model_id" = model."id"
  AND profile."key" = 'portrait-standard'
  AND profile."task" = 'portrait'
  AND profile."operation" = 'generate'
  AND profile."enabled" = true
  AND profile."builtin" = true
  AND profile."is_default" = false
  AND model."slug" = 'qwen/qwen-image-2512'
  AND model."can_generate" = true
  AND model."for_portrait" = true
  AND model."builtin" = true
  AND NOT EXISTS (
    SELECT 1
    FROM "image_model_profiles" AS existing
    WHERE existing."task" = 'portrait'
      AND existing."enabled" = true
      AND existing."is_default" = true
  );
