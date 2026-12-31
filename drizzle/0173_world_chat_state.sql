ALTER TABLE "character_chat_state" DROP CONSTRAINT "character_chat_state_character_id_characters_id_fk";
--> statement-breakpoint
ALTER TABLE "character_chat_state" ADD COLUMN "library_character_id" text;--> statement-breakpoint
ALTER TABLE "character_chat_state" ADD COLUMN "world_actor_id" text;--> statement-breakpoint
ALTER TABLE "character_chat_state" ADD CONSTRAINT "character_chat_state_library_character_id_characters_id_fk" FOREIGN KEY ("library_character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "character_chat_state" ADD CONSTRAINT "chat_state_world_member_fk" FOREIGN KEY ("chat_id","world_actor_id") REFERENCES "public"."world_chat_members"("chat_id","actor_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- State persists across Library deletion. Ordinary state retains the old
-- Library cascade. World state is instead owned by an actual roster member.
CREATE FUNCTION bind_chat_state_character() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM world_chat_members WHERE chat_id = NEW.chat_id AND actor_id = NEW.character_id) THEN
    NEW.world_actor_id := NEW.character_id;
    NEW.library_character_id := NULL;
  ELSE
    NEW.library_character_id := NEW.character_id;
    NEW.world_actor_id := NULL;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER bind_chat_state_identity BEFORE INSERT OR UPDATE OF character_id, chat_id, library_character_id, world_actor_id
ON character_chat_state FOR EACH ROW EXECUTE FUNCTION bind_chat_state_character();
--> statement-breakpoint
CREATE FUNCTION adopt_world_member_state() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE character_chat_state s SET character_id = NEW.actor_id
    FROM chat_participants p WHERE p.chat_id = NEW.chat_id AND p.sort = NEW.sort
      AND s.chat_id = p.chat_id AND s.character_id = p.character_id;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER adopt_world_member_state AFTER INSERT ON world_chat_members
FOR EACH ROW EXECUTE FUNCTION adopt_world_member_state();
--> statement-breakpoint
UPDATE character_chat_state s SET character_id = m.actor_id
FROM chat_participants p JOIN world_chat_members m ON p.chat_id = m.chat_id AND p.sort = m.sort
WHERE s.chat_id = p.chat_id AND s.character_id = p.character_id;
--> statement-breakpoint
UPDATE character_chat_state SET library_character_id = character_id WHERE world_actor_id IS NULL;
--> statement-breakpoint
ALTER TABLE "character_chat_state" ADD CONSTRAINT "chat_state_character_identity" CHECK (num_nonnulls("character_chat_state"."library_character_id", "character_chat_state"."world_actor_id") = 1
      and "character_chat_state"."character_id" = coalesce("character_chat_state"."world_actor_id", "character_chat_state"."library_character_id"));
