CREATE TABLE "image_provider_tasks" (
	"image_id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"provider" text NOT NULL,
	"task_id" text NOT NULL,
	"token" text NOT NULL,
	"imported_image_id" text,
	"next_cleanup_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "image_provider_tasks_cleanup_idx" ON "image_provider_tasks" USING btree ("next_cleanup_at");
--> statement-breakpoint
-- Seed exact catalog identities without changing the owner's enabled state.
INSERT INTO image_models (id, slug, label, can_generate, can_edit, reference_field, max_references, for_portrait, for_variant, sort)
SELECT slug, slug, label, true, true, 'inputImage', refs, true, true, 1000
FROM (VALUES
  ('wiro/bytedance/seedream-5-5', 'Seedream 5.5', 1),
  ('wiro/bytedance/seedream-5-5-advanced', 'Seedream 5.5 Advanced', 10),
  ('wiro/bytedance/seedream-5-5-uncensored', 'Seedream 5.5 Uncensored', 1),
  ('wiro/bytedance/seedream-5-5-uncensored-advanced', 'Seedream 5.5 Uncensored Advanced', 10)
) AS seed(slug, label, refs)
ON CONFLICT (slug) DO UPDATE SET
  can_generate = EXCLUDED.can_generate, can_edit = EXCLUDED.can_edit,
  reference_field = EXCLUDED.reference_field, max_references = EXCLUDED.max_references,
  for_portrait = EXCLUDED.for_portrait, for_variant = EXCLUDED.for_variant;
--> statement-breakpoint
INSERT INTO image_model_profiles (id, image_model_id, key, label, task, operation, prompt_strategy, reference_policy, sort)
SELECT model.slug || ':' || lane.key, model.id, lane.key, model.label, lane.task, lane.operation, lane.strategy, lane.policy, 1000
FROM image_models model
CROSS JOIN (VALUES
  ('portrait-standard', 'portrait', 'generate', 'text_to_image_description', '{}'::jsonb),
  ('variant-standard', 'variant', 'edit', 'instruction_edit',
   '{"allowedRoles":["identity"],"requiredRoles":["identity"],"roleOrder":["identity"]}'::jsonb)
) AS lane(key, task, operation, strategy, policy)
WHERE model.slug IN (
  'wiro/bytedance/seedream-5-5', 'wiro/bytedance/seedream-5-5-advanced',
  'wiro/bytedance/seedream-5-5-uncensored', 'wiro/bytedance/seedream-5-5-uncensored-advanced'
)
ON CONFLICT (image_model_id, key) DO NOTHING;
