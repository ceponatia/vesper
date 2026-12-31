CREATE TABLE "world_chat_relationships" (
	"chat_id" text NOT NULL,
	"from_actor_id" text NOT NULL,
	"to_actor_id" text NOT NULL,
	"record" jsonb NOT NULL,
	CONSTRAINT "world_chat_relationships_chat_id_from_actor_id_to_actor_id_pk" PRIMARY KEY("chat_id","from_actor_id","to_actor_id")
);
--> statement-breakpoint
ALTER TABLE "world_chat_relationships" ADD CONSTRAINT "world_relationship_from_member_fk" FOREIGN KEY ("chat_id","from_actor_id") REFERENCES "public"."world_chat_members"("chat_id","actor_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "world_chat_relationships" ADD CONSTRAINT "world_relationship_to_member_fk" FOREIGN KEY ("chat_id","to_actor_id") REFERENCES "public"."world_chat_members"("chat_id","actor_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Capture directed edges once when an older group conversation becomes a
-- world. Resolve both ends while the original participant rows still exist.
CREATE FUNCTION copy_world_chat_relationships(target_chat text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO world_chat_relationships (chat_id, from_actor_id, to_actor_id, record)
    SELECT edge.chat_id, src.actor_id, dest.actor_id, edge.record
    FROM character_chat_relationships edge
    JOIN chat_participants a ON a.chat_id = edge.chat_id AND a.character_id = edge.from_character_id
    JOIN chat_participants b ON b.chat_id = edge.chat_id AND b.character_id = edge.to_character_id
    JOIN world_chat_members src ON src.chat_id = edge.chat_id AND src.sort = a.sort
    JOIN world_chat_members dest ON dest.chat_id = edge.chat_id AND dest.sort = b.sort
    WHERE (target_chat IS NULL OR edge.chat_id = target_chat) AND src.actor_id <> dest.actor_id
    ON CONFLICT DO NOTHING;
$$;
--> statement-breakpoint
CREATE FUNCTION adopt_world_chat_relationships() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM copy_world_chat_relationships(NEW.chat_id);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER adopt_world_chat_relationships AFTER INSERT ON world_chat_members
FOR EACH ROW EXECUTE FUNCTION adopt_world_chat_relationships();
--> statement-breakpoint
SELECT copy_world_chat_relationships(NULL);
