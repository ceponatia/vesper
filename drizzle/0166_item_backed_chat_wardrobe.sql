ALTER TABLE "character_chat_state" ADD COLUMN "wardrobe_known" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_scenario_presets" ADD COLUMN "wardrobe_item_ids" jsonb;