CREATE TABLE "chat_playtest_runs" (
	"chat_id" text PRIMARY KEY NOT NULL,
	"fixture_id" text NOT NULL,
	"outcome" jsonb
);
--> statement-breakpoint
ALTER TABLE "chat_playtest_runs" ADD CONSTRAINT "chat_playtest_runs_chat_id_character_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."character_chats"("id") ON DELETE cascade ON UPDATE no action;