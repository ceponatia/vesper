ALTER TABLE "runpod_worker_lease" ADD COLUMN "provider_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runpod_worker_lease" ADD COLUMN "ready_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runpod_worker_lease" ADD COLUMN "termination_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runpod_worker_lease" ADD COLUMN "last_termination_attempt_at" timestamp with time zone;