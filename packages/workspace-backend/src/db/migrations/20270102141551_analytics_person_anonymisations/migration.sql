CREATE TABLE "analytics_person_anonymisations" (
	"account_id" text PRIMARY KEY,
	"request_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX "analytics_person_anonymisations_due_idx" ON "analytics_person_anonymisations" ("next_attempt_at");