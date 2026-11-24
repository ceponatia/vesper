ALTER TABLE "image_models" ADD COLUMN "for_image_generator" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "image_models" ADD COLUMN "for_image_lab" boolean DEFAULT true NOT NULL;
