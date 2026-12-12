CREATE TABLE "unlimited_auto_renewal_reminder_deliveries" (
	"payment_attempt_id" text,
	"renewal_on" date,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"claim_token" text,
	"claim_expires_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"last_failure_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "unlimited_auto_renewal_reminder_deliveries_pk" PRIMARY KEY("payment_attempt_id","renewal_on"),
	CONSTRAINT "unlimited_auto_renewal_reminder_state_check" CHECK ("state" in ('pending', 'sending', 'sent') and (
        ("state" = 'pending' and "claim_token" is null and "claim_expires_at" is null and "sent_at" is null) or
        ("state" = 'sending' and "claim_token" is not null and "claim_expires_at" is not null and "sent_at" is null) or
        ("state" = 'sent' and "claim_token" is null and "claim_expires_at" is null and "sent_at" is not null)
      )),
	CONSTRAINT "unlimited_auto_renewal_reminder_attempt_count_check" CHECK ("attempt_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "unlimited_auto_renewal_authorizations" ADD COLUMN "provider_contract_id" text;--> statement-breakpoint
ALTER TABLE "unlimited_auto_renewal_authorizations" ADD COLUMN "latest_card_order_id" text;--> statement-breakpoint
ALTER TABLE "unlimited_auto_renewal_authorizations" ADD COLUMN "scheduled_order_id" text;--> statement-breakpoint
ALTER TABLE "unlimited_auto_renewal_authorizations" ADD COLUMN "failure_notice_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "unlimited_auto_renewal_authorizations" ADD CONSTRAINT "unlimited_auto_renewal_authorizations_scheduled_order_id_key" UNIQUE("scheduled_order_id");--> statement-breakpoint
CREATE INDEX "unlimited_auto_renewal_reminder_due_idx" ON "unlimited_auto_renewal_reminder_deliveries" ("renewal_on","state","payment_attempt_id");--> statement-breakpoint
ALTER TABLE "unlimited_auto_renewal_authorizations" ADD CONSTRAINT "unlimited_auto_renewal_authorizations_4gQ6pZhJ0hhQ_fkey" FOREIGN KEY ("scheduled_order_id") REFERENCES "orders"("id");--> statement-breakpoint
ALTER TABLE "unlimited_auto_renewal_reminder_deliveries" ADD CONSTRAINT "unlimited_auto_renewal_reminder_deliveries_dF0L1oKOt7C6_fkey" FOREIGN KEY ("payment_attempt_id") REFERENCES "unlimited_auto_renewal_authorizations"("payment_attempt_id") ON DELETE CASCADE;