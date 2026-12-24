CREATE TABLE "email_campaign_automation_address_claims" (
	"address_key" text PRIMARY KEY,
	"run_id" text NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "email_campaign_automation_preview_rows" ADD COLUMN "address_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "email_campaign_automation_address_claims_run_idx" ON "email_campaign_automation_address_claims" ("run_id");--> statement-breakpoint
ALTER TABLE "email_campaign_automation_address_claims" ADD CONSTRAINT "email_campaign_automation_address_claims_1xCx1txKlW2n_fkey" FOREIGN KEY ("run_id") REFERENCES "email_campaign_automation_runs"("id") ON DELETE CASCADE;