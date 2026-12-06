CREATE TABLE "runpod_video_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"worker_name" text NOT NULL,
	"settings" jsonb NOT NULL,
	"media_digests" jsonb NOT NULL,
	"metrics" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"saved_at" timestamp with time zone,
	CONSTRAINT "runpod_video_runs_saved_metrics" CHECK (("runpod_video_runs"."saved_at" IS NULL) = ("runpod_video_runs"."metrics" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "runpod_video_runs" ADD CONSTRAINT "runpod_video_runs_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runpod_video_runs_owner_saved_idx" ON "runpod_video_runs" USING btree ("owner_id","saved_at" DESC NULLS LAST) WHERE "runpod_video_runs"."saved_at" IS NOT NULL;