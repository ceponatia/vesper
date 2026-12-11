CREATE TABLE "hosted_video_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"settings" jsonb NOT NULL,
	"media_digests" jsonb NOT NULL,
	"status" text NOT NULL,
	"task_id" text,
	"task_token" text,
	"output_sha256" text,
	"message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"saved_at" timestamp with time zone,
	"cleaned_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "hosted_video_runs" ADD CONSTRAINT "hosted_video_runs_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "hosted_video_runs_owner_created_idx" ON "hosted_video_runs" USING btree ("owner_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);