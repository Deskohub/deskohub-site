CREATE TABLE "email_campaign_automation_fire_addresses" (
	"campaign_id" text,
	"fire_at" timestamp with time zone,
	"dotypos_customer_id" text,
	"address_key" text NOT NULL,
	CONSTRAINT "email_campaign_automation_fire_addresses_pkey" PRIMARY KEY("campaign_id","fire_at","dotypos_customer_id")
);
--> statement-breakpoint
ALTER TABLE "email_campaign_automation_preview_rows" ADD COLUMN "address_key" text;--> statement-breakpoint
CREATE INDEX "email_campaign_automation_fire_addresses_key_idx" ON "email_campaign_automation_fire_addresses" ("address_key");--> statement-breakpoint
ALTER TABLE "email_campaign_automation_fire_addresses" ADD CONSTRAINT "email_campaign_automation_fire_addresses_fire_fk" FOREIGN KEY ("campaign_id","fire_at") REFERENCES "email_campaign_automation_schedule_fires"("campaign_id","fire_at") ON DELETE CASCADE;