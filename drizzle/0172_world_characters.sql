CREATE TABLE "world_character_revisions" (
	"branch_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"sequence" bigint NOT NULL,
	"owner_id" text NOT NULL,
	"source_id" text,
	"name" text NOT NULL,
	"profile" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"avatar_image_id" text,
	"accepted_avatar_image_id" text,
	"chat_model" text DEFAULT '' NOT NULL,
	"provenance" text DEFAULT 'creation' NOT NULL,
	"request_id" text,
	"request_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "world_character_revision_pk" PRIMARY KEY("branch_id","actor_id","sequence"),
	CONSTRAINT "world_character_import_request" UNIQUE("branch_id","request_id")
);
--> statement-breakpoint
CREATE TABLE "world_chat_members" (
	"chat_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"memory_group_id" text NOT NULL,
	"sort" integer NOT NULL,
	CONSTRAINT "world_chat_members_chat_id_actor_id_pk" PRIMARY KEY("chat_id","actor_id"),
	CONSTRAINT "world_chat_member_order" UNIQUE("chat_id","sort")
);
--> statement-breakpoint
ALTER TABLE "character_chat_messages" ADD COLUMN "speaker_world_actor_id" text;--> statement-breakpoint
ALTER TABLE "world_character_revisions" ADD CONSTRAINT "world_character_revisions_branch_id_sim_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."sim_branches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "world_chat_members" ADD CONSTRAINT "world_chat_members_chat_id_character_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."character_chats"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "world_character_portrait" ON "world_character_revisions" USING btree ("avatar_image_id");--> statement-breakpoint
CREATE INDEX "world_character_identity" ON "world_character_revisions" USING btree ("accepted_avatar_image_id");
--> statement-breakpoint
-- One recovery path for populated databases and authority flips by older Machines
-- during rollout. Never refresh a seed, including one with an unavailable source.
CREATE FUNCTION seed_world_character(target_chat text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  c character_chats%ROWTYPE;
  member record;
  actor text;
  seed_name text;
  root_branch text;
BEGIN
  SELECT * INTO c FROM character_chats WHERE id = target_chat;
  IF NOT FOUND OR c.engine_authority NOT IN ('successor_narrative_view', 'successor_authoritative')
    OR NOT EXISTS (SELECT 1 FROM sim_branches WHERE id = c.sim_branch_id)
    OR c.sim_primary_actor_id IS NULL OR c.sim_player_actor_id IS NULL
    THEN RETURN; END IF;

  WITH RECURSIVE lineage AS (
    SELECT id, parent_branch_id FROM sim_branches WHERE id = c.sim_branch_id
    UNION
    SELECT b.id, b.parent_branch_id FROM sim_branches b JOIN lineage l ON b.id = l.parent_branch_id
  ) SELECT id INTO root_branch FROM lineage WHERE parent_branch_id IS NULL;
  IF root_branch IS NULL THEN RETURN; END IF;

  FOR member IN
    SELECT p.character_id, p.memory_group_id, p.sort, l.id AS source, l.name, l.profile, l.tags,
           l.avatar_image_id, l.accepted_avatar_image_id, l.chat_model
    FROM (SELECT 0 AS position UNION SELECT sort FROM chat_participants WHERE chat_id = c.id) positions
    LEFT JOIN chat_participants p ON p.chat_id = c.id AND p.sort = positions.position
    LEFT JOIN characters l ON l.id = p.character_id AND l.owner_id = c.owner_id
    ORDER BY positions.position, p.character_id
  LOOP
    actor := CASE WHEN coalesce(member.sort, 0) = 0 THEN c.sim_primary_actor_id
                  ELSE 'member-' || md5(c.id || ':' || member.character_id) END;
    SELECT name INTO seed_name FROM sim_characters
      WHERE branch_id = c.sim_branch_id AND character_id = actor;
    INSERT INTO world_chat_members (chat_id, actor_id, memory_group_id, sort)
      VALUES (c.id, actor, coalesce(member.memory_group_id, 'world-' || c.id), coalesce(member.sort, 0))
      ON CONFLICT DO NOTHING;

    -- Child branches resolve revisions from their bounded ancestry. Do not
    -- manufacture a new sequence-zero copy at the time of a later fork.
    IF NOT EXISTS (SELECT 1 FROM world_character_revisions WHERE branch_id = root_branch AND actor_id = actor AND sequence = 0) THEN
      INSERT INTO world_character_revisions
        (branch_id, actor_id, sequence, owner_id, source_id, name, profile, tags,
         avatar_image_id, accepted_avatar_image_id, chat_model, provenance)
      VALUES (root_branch, actor, 0, c.owner_id, member.source,
              coalesce(seed_name, member.name, 'Unknown character'),
              coalesce(member.profile, '{}'::jsonb), coalesce(member.tags, '[]'::jsonb),
              member.avatar_image_id, member.accepted_avatar_image_id, coalesce(member.chat_model, ''),
              CASE WHEN member.source IS NULL OR jsonb_typeof(member.profile) <> 'object'
                   THEN 'unavailable' ELSE 'backfill' END)
      ON CONFLICT DO NOTHING;
    END IF;
    UPDATE character_chat_messages SET speaker_world_actor_id = actor
      WHERE chat_id = c.id AND speaker_character_id = member.character_id AND speaker_world_actor_id IS NULL;
  END LOOP;
END $$;
--> statement-breakpoint
CREATE FUNCTION on_world_character_link() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM seed_world_character(NEW.id);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER world_character_link AFTER UPDATE OF engine_authority, sim_branch_id, sim_primary_actor_id, sim_player_actor_id
ON character_chats FOR EACH ROW EXECUTE FUNCTION on_world_character_link();
--> statement-breakpoint
SELECT seed_world_character(id) FROM character_chats
  WHERE engine_authority IN ('successor_narrative_view', 'successor_authoritative')
    AND sim_branch_id IS NOT NULL ORDER BY created_at, id;
