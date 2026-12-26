CREATE TABLE "unlimited_renewal_agreements" (
	"id" text PRIMARY KEY DEFAULT uuid_generate_v7(),
	"account_id" text NOT NULL,
	"accepted_attempt_id" text NOT NULL UNIQUE,
	"provider_contract_id" text NOT NULL,
	"latest_card_order_id" text,
	"amount_value" integer NOT NULL,
	"amount_exponent" integer NOT NULL,
	"currency" text NOT NULL,
	"terms_path" text NOT NULL,
	"terms_hash" text NOT NULL,
	"quote_fingerprint" text NOT NULL,
	"accepted_at" timestamp with time zone NOT NULL,
	"current_pass_id" text UNIQUE,
	"next_renewal_on" date NOT NULL,
	"renewal_order_id" text UNIQUE,
	"renewal_tried_at" timestamp with time zone,
	"renewal_problem" text,
	"charge_started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	CONSTRAINT "unlimited_renewal_agreements_amount_check" CHECK ("amount_value" > 0 and "amount_exponent" >= 0 and "currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "unlimited_renewal_agreements_evidence_check" CHECK ("terms_hash" ~ '^[0-9a-f]{64}$' and "quote_fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "unlimited_renewal_agreements_charge_check" CHECK ("charge_started_at" is null or "renewal_order_id" is not null),
	CONSTRAINT "unlimited_renewal_agreements_end_check" CHECK (("ended_at" is null) = ("end_reason" is null)
        and "end_reason" in ('customer', 'replaced', 'staff', 'withdrawn', 'account-closed', 'payment-failed', 'not-renewed'))
);
--> statement-breakpoint
CREATE TABLE "unlimited_renewal_notices" (
	"agreement_id" text,
	"kind" text,
	"renewal_on" date,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"claim_token" text,
	"claim_expires_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "unlimited_renewal_notices_pk" PRIMARY KEY("agreement_id","kind","renewal_on"),
	CONSTRAINT "unlimited_renewal_notices_kind_check" CHECK ("kind" in ('reminder', 'customer-not-renewed', 'staff-not-renewed', 'customer-unconfirmed', 'staff-unconfirmed', 'customer-refund', 'staff-refund')),
	CONSTRAINT "unlimited_renewal_notices_state_check" CHECK ("state" in ('pending', 'sending', 'sent')
        and ("state" = 'sending') = ("claim_token" is not null)
        and ("state" = 'sending') = ("claim_expires_at" is not null)
        and ("state" = 'sent') = ("sent_at" is not null)),
	CONSTRAINT "unlimited_renewal_notices_attempt_count_check" CHECK ("attempt_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "pass_purchases" ADD COLUMN "renewal_agreement_id" text;--> statement-breakpoint
ALTER TABLE "pass_purchases" ADD COLUMN "renewed_desk_name" text;--> statement-breakpoint
CREATE INDEX "pass_purchases_renewal_agreement_idx" ON "pass_purchases" ("renewal_agreement_id");--> statement-breakpoint
CREATE INDEX "unlimited_renewal_agreements_account_idx" ON "unlimited_renewal_agreements" ("account_id");--> statement-breakpoint
CREATE INDEX "unlimited_renewal_agreements_due_idx" ON "unlimited_renewal_agreements" ("next_renewal_on") WHERE "ended_at" is null;--> statement-breakpoint
CREATE INDEX "unlimited_renewal_notices_unsent_idx" ON "unlimited_renewal_notices" ("kind","updated_at") WHERE "state" <> 'sent';--> statement-breakpoint
ALTER TABLE "pass_purchases" ADD CONSTRAINT "pass_purchases_9yXA4lEeTU1V_fkey" FOREIGN KEY ("renewal_agreement_id") REFERENCES "unlimited_renewal_agreements"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "unlimited_renewal_agreements" ADD CONSTRAINT "unlimited_renewal_agreements_rIslUywk1av2_fkey" FOREIGN KEY ("account_id") REFERENCES "customer_accounts"("id");--> statement-breakpoint
ALTER TABLE "unlimited_renewal_agreements" ADD CONSTRAINT "unlimited_renewal_agreements_DuZExyvdtBX6_fkey" FOREIGN KEY ("accepted_attempt_id") REFERENCES "payment_attempts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "unlimited_renewal_agreements" ADD CONSTRAINT "unlimited_renewal_agreements_CejRuEw0rHyb_fkey" FOREIGN KEY ("current_pass_id") REFERENCES "pass_purchases"("id");--> statement-breakpoint
ALTER TABLE "unlimited_renewal_agreements" ADD CONSTRAINT "unlimited_renewal_agreements_renewal_order_id_orders_id_fkey" FOREIGN KEY ("renewal_order_id") REFERENCES "orders"("id");--> statement-breakpoint
ALTER TABLE "unlimited_renewal_notices" ADD CONSTRAINT "unlimited_renewal_notices_faI302lHZlLk_fkey" FOREIGN KEY ("agreement_id") REFERENCES "unlimited_renewal_agreements"("id") ON DELETE CASCADE;