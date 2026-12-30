CREATE TABLE "invoice_partial_credit_notice_deliveries" (
	"id" text PRIMARY KEY DEFAULT uuid_generate_v7(),
	"audience" text NOT NULL,
	"state" text NOT NULL,
	"attempt_count" integer NOT NULL,
	"provider_delivery_id" text,
	"failure_code" text,
	"accepted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"partial_credit_id" text NOT NULL,
	CONSTRAINT "invoice_partial_credit_notice_deliveries_audience_check" CHECK ("audience" in ('customer', 'internal')),
	CONSTRAINT "invoice_partial_credit_notice_deliveries_state_check" CHECK ("state" in ('processing', 'accepted', 'failed')),
	CONSTRAINT "invoice_partial_credit_notice_deliveries_attempt_count_check" CHECK ("attempt_count" > 0),
	CONSTRAINT "invoice_partial_credit_notice_deliveries_accepted_check" CHECK ("state" <> 'accepted' or ("provider_delivery_id" is not null and "accepted_at" is not null and "failure_code" is null)),
	CONSTRAINT "invoice_partial_credit_notice_deliveries_failed_check" CHECK ("state" <> 'failed' or "failure_code" is not null)
);
--> statement-breakpoint
CREATE TABLE "invoice_partial_credits" (
	"id" text PRIMARY KEY DEFAULT uuid_generate_v7(),
	"invoice_id" text NOT NULL,
	"document_number" text NOT NULL,
	"numbering_year" integer NOT NULL,
	"numbering_sequence" integer NOT NULL,
	"credited_amount" text NOT NULL,
	"currency" text NOT NULL,
	"cause" text NOT NULL,
	"source" text NOT NULL,
	"actor_account_id" text,
	"actor_account_email" text,
	"withdrawal_id" text,
	"request_id" text,
	"key_id" text NOT NULL,
	"encrypted_document" bytea NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	CONSTRAINT "invoice_partial_credits_numbering_sequence_check" CHECK ("numbering_sequence" > 0),
	CONSTRAINT "invoice_partial_credits_key_id_check" CHECK ("key_id" ~ '^[A-Z][A-Z0-9_]{2,31}$'),
	CONSTRAINT "invoice_partial_credits_issued_at_year_check" CHECK ("numbering_year" = extract(year from "issued_at" at time zone 'Europe/Prague')::integer),
	CONSTRAINT "invoice_partial_credits_amount_check" CHECK ("credited_amount" ~ '^[0-9]+(\.[0-9]{1,2})?$' and ("credited_amount")::numeric > 0),
	CONSTRAINT "invoice_partial_credits_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "invoice_partial_credits_cause_check" CHECK ("cause" in ('customer_withdrawal', 'partial_credit')),
	CONSTRAINT "invoice_partial_credits_source_check" CHECK ("source" in ('admin-ui', 'dhw-cli', 'assistant', 'customer-withdrawal')),
	CONSTRAINT "invoice_partial_credits_email_check" CHECK (("source" = 'customer-withdrawal' and "actor_account_email" is null) or ("source" <> 'customer-withdrawal' and "actor_account_email" is not null and btrim("actor_account_email") <> '')),
	CONSTRAINT "invoice_partial_credits_withdrawal_check" CHECK (("source" = 'customer-withdrawal' and "cause" = 'customer_withdrawal' and "withdrawal_id" is not null and "request_id" is null) or ("source" <> 'customer-withdrawal' and "cause" = 'partial_credit' and "withdrawal_id" is null)),
	CONSTRAINT "invoice_partial_credits_request_id_check" CHECK ("request_id" is null or btrim("request_id") <> '')
);
--> statement-breakpoint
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
ALTER TABLE "corrective_documents" ADD COLUMN "event_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "corrective_documents" ADD COLUMN "prior_corrective_document_numbers" text[];--> statement-breakpoint
ALTER TABLE "invoice_cancellations" ADD COLUMN "withdrawal_id" text;--> statement-breakpoint
ALTER TABLE "pass_purchases" ADD COLUMN "renewal_agreement_id" text;--> statement-breakpoint
ALTER TABLE "pass_purchases" ADD COLUMN "renewed_desk_name" text;--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_cancellations_invoice_withdrawal_unique_idx" ON "invoice_cancellations" ("invoice_id","withdrawal_id") WHERE "withdrawal_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_partial_credit_notice_deliveries_credit_audience_unique_idx" ON "invoice_partial_credit_notice_deliveries" ("partial_credit_id","audience");--> statement-breakpoint
CREATE INDEX "invoice_partial_credit_notice_deliveries_state_updated_idx" ON "invoice_partial_credit_notice_deliveries" ("state","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_partial_credits_number_unique_idx" ON "invoice_partial_credits" ("document_number");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_partial_credits_year_sequence_unique_idx" ON "invoice_partial_credits" ("numbering_year","numbering_sequence");--> statement-breakpoint
CREATE INDEX "invoice_partial_credits_invoice_issued_idx" ON "invoice_partial_credits" ("invoice_id","issued_at");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_partial_credits_invoice_withdrawal_unique_idx" ON "invoice_partial_credits" ("invoice_id","withdrawal_id") WHERE "withdrawal_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_partial_credits_invoice_request_unique_idx" ON "invoice_partial_credits" ("invoice_id","request_id") WHERE "request_id" is not null;--> statement-breakpoint
CREATE INDEX "pass_purchases_renewal_agreement_idx" ON "pass_purchases" ("renewal_agreement_id");--> statement-breakpoint
CREATE INDEX "unlimited_renewal_agreements_account_idx" ON "unlimited_renewal_agreements" ("account_id");--> statement-breakpoint
CREATE INDEX "unlimited_renewal_agreements_due_idx" ON "unlimited_renewal_agreements" ("next_renewal_on") WHERE "ended_at" is null;--> statement-breakpoint
CREATE INDEX "unlimited_renewal_notices_unsent_idx" ON "unlimited_renewal_notices" ("kind","updated_at") WHERE "state" <> 'sent';--> statement-breakpoint
ALTER TABLE "invoice_cancellations" ADD CONSTRAINT "invoice_cancellations_0g1vSVcYp3Ho_fkey" FOREIGN KEY ("withdrawal_id") REFERENCES "contract_withdrawals"("id");--> statement-breakpoint
ALTER TABLE "invoice_partial_credit_notice_deliveries" ADD CONSTRAINT "invoice_partial_credit_notice_deliveries_zl4Zegw0006Y_fkey" FOREIGN KEY ("partial_credit_id") REFERENCES "invoice_partial_credits"("id");--> statement-breakpoint
ALTER TABLE "invoice_partial_credits" ADD CONSTRAINT "invoice_partial_credits_invoice_id_invoices_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id");--> statement-breakpoint
ALTER TABLE "invoice_partial_credits" ADD CONSTRAINT "invoice_partial_credits_actor_account_id_user_id_fkey" FOREIGN KEY ("actor_account_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "invoice_partial_credits" ADD CONSTRAINT "invoice_partial_credits_COUnF5TdRQLi_fkey" FOREIGN KEY ("withdrawal_id") REFERENCES "contract_withdrawals"("id");--> statement-breakpoint
ALTER TABLE "pass_purchases" ADD CONSTRAINT "pass_purchases_9yXA4lEeTU1V_fkey" FOREIGN KEY ("renewal_agreement_id") REFERENCES "unlimited_renewal_agreements"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "unlimited_renewal_agreements" ADD CONSTRAINT "unlimited_renewal_agreements_rIslUywk1av2_fkey" FOREIGN KEY ("account_id") REFERENCES "customer_accounts"("id");--> statement-breakpoint
ALTER TABLE "unlimited_renewal_agreements" ADD CONSTRAINT "unlimited_renewal_agreements_DuZExyvdtBX6_fkey" FOREIGN KEY ("accepted_attempt_id") REFERENCES "payment_attempts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "unlimited_renewal_agreements" ADD CONSTRAINT "unlimited_renewal_agreements_CejRuEw0rHyb_fkey" FOREIGN KEY ("current_pass_id") REFERENCES "pass_purchases"("id");--> statement-breakpoint
ALTER TABLE "unlimited_renewal_agreements" ADD CONSTRAINT "unlimited_renewal_agreements_renewal_order_id_orders_id_fkey" FOREIGN KEY ("renewal_order_id") REFERENCES "orders"("id");--> statement-breakpoint
ALTER TABLE "unlimited_renewal_notices" ADD CONSTRAINT "unlimited_renewal_notices_faI302lHZlLk_fkey" FOREIGN KEY ("agreement_id") REFERENCES "unlimited_renewal_agreements"("id") ON DELETE CASCADE;
--> statement-breakpoint
-- ============================================================================
-- HAND-WRITTEN SQL BEGIN (keep verbatim when regenerating this migration)
-- ============================================================================
CREATE OR REPLACE FUNCTION reject_invoice_partial_credit_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
	IF TG_OP = 'UPDATE'
		AND NEW.actor_account_id IS NULL
		AND OLD.actor_account_id IS NOT NULL
		AND NEW.id IS NOT DISTINCT FROM OLD.id
		AND NEW.invoice_id IS NOT DISTINCT FROM OLD.invoice_id
		AND NEW.document_number IS NOT DISTINCT FROM OLD.document_number
		AND NEW.numbering_year IS NOT DISTINCT FROM OLD.numbering_year
		AND NEW.numbering_sequence IS NOT DISTINCT FROM OLD.numbering_sequence
		AND NEW.credited_amount IS NOT DISTINCT FROM OLD.credited_amount
		AND NEW.currency IS NOT DISTINCT FROM OLD.currency
		AND NEW.cause IS NOT DISTINCT FROM OLD.cause
		AND NEW.source IS NOT DISTINCT FROM OLD.source
		AND NEW.actor_account_email IS NOT DISTINCT FROM OLD.actor_account_email
		AND NEW.withdrawal_id IS NOT DISTINCT FROM OLD.withdrawal_id
		AND NEW.request_id IS NOT DISTINCT FROM OLD.request_id
		AND NEW.key_id IS NOT DISTINCT FROM OLD.key_id
		AND NEW.encrypted_document IS NOT DISTINCT FROM OLD.encrypted_document
		AND NEW.issued_at IS NOT DISTINCT FROM OLD.issued_at
	THEN
		RETURN NEW;
	END IF;
	RAISE EXCEPTION 'issued partial credit notes are immutable' USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS invoice_partial_credits_immutable ON "invoice_partial_credits";
--> statement-breakpoint
CREATE TRIGGER invoice_partial_credits_immutable
BEFORE UPDATE OR DELETE ON "invoice_partial_credits"
FOR EACH ROW
EXECUTE FUNCTION reject_invoice_partial_credit_mutation();
-- ============================================================================
-- HAND-WRITTEN SQL END
-- ============================================================================
