CREATE TABLE "character_appearance_blurbs" (
	"character_id" text NOT NULL,
	"fingerprint" text NOT NULL,
	"authoring_revision" integer NOT NULL,
	"status" text NOT NULL,
	"failure" text,
	"blurb" text,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	CONSTRAINT "character_appearance_blurbs_character_id_fingerprint_pk" PRIMARY KEY("character_id","fingerprint")
);
--> statement-breakpoint
ALTER TABLE "character_appearance_blurbs" ADD CONSTRAINT "character_appearance_blurbs_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "character_appearance_blurbs_queue_idx" ON "character_appearance_blurbs" USING btree ("status","published_at");--> statement-breakpoint
CREATE INDEX "character_appearance_blurbs_latest_idx" ON "character_appearance_blurbs" USING btree ("character_id","published_at" DESC NULLS LAST);