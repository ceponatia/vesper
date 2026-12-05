CREATE TABLE "runpod_worker_lease" (
	"id" integer PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"pod_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runpod_worker_singleton" CHECK ("runpod_worker_lease"."id" = 1)
);
