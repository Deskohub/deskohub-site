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
ALTER TABLE "invoice_cancellations" ADD COLUMN "withdrawal_id" text;--> statement-breakpoint
ALTER TABLE "invoice_cancellations" ALTER COLUMN "actor_account_email" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_cancellations_invoice_withdrawal_unique_idx" ON "invoice_cancellations" ("invoice_id","withdrawal_id") WHERE "withdrawal_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_partial_credit_notice_deliveries_credit_audience_unique_idx" ON "invoice_partial_credit_notice_deliveries" ("partial_credit_id","audience");--> statement-breakpoint
CREATE INDEX "invoice_partial_credit_notice_deliveries_state_updated_idx" ON "invoice_partial_credit_notice_deliveries" ("state","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_partial_credits_number_unique_idx" ON "invoice_partial_credits" ("document_number");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_partial_credits_year_sequence_unique_idx" ON "invoice_partial_credits" ("numbering_year","numbering_sequence");--> statement-breakpoint
CREATE INDEX "invoice_partial_credits_invoice_issued_idx" ON "invoice_partial_credits" ("invoice_id","issued_at");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_partial_credits_invoice_withdrawal_unique_idx" ON "invoice_partial_credits" ("invoice_id","withdrawal_id") WHERE "withdrawal_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_partial_credits_invoice_request_unique_idx" ON "invoice_partial_credits" ("invoice_id","request_id") WHERE "request_id" is not null;--> statement-breakpoint
ALTER TABLE "invoice_cancellations" ADD CONSTRAINT "invoice_cancellations_0g1vSVcYp3Ho_fkey" FOREIGN KEY ("withdrawal_id") REFERENCES "contract_withdrawals"("id");--> statement-breakpoint
ALTER TABLE "invoice_partial_credit_notice_deliveries" ADD CONSTRAINT "invoice_partial_credit_notice_deliveries_zl4Zegw0006Y_fkey" FOREIGN KEY ("partial_credit_id") REFERENCES "invoice_partial_credits"("id");--> statement-breakpoint
ALTER TABLE "invoice_partial_credits" ADD CONSTRAINT "invoice_partial_credits_invoice_id_invoices_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id");--> statement-breakpoint
ALTER TABLE "invoice_partial_credits" ADD CONSTRAINT "invoice_partial_credits_actor_account_id_user_id_fkey" FOREIGN KEY ("actor_account_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "invoice_partial_credits" ADD CONSTRAINT "invoice_partial_credits_COUnF5TdRQLi_fkey" FOREIGN KEY ("withdrawal_id") REFERENCES "contract_withdrawals"("id");--> statement-breakpoint
ALTER TABLE "invoice_cancellations" ADD CONSTRAINT "invoice_cancellations_withdrawal_check" CHECK (("source" = 'customer-withdrawal' and "cause" = 'customer_withdrawal' and "withdrawal_id" is not null) or ("source" <> 'customer-withdrawal' and "cause" <> 'customer_withdrawal' and "withdrawal_id" is null));--> statement-breakpoint
ALTER TABLE "invoice_cancellations" DROP CONSTRAINT "invoice_cancellations_cause_check", ADD CONSTRAINT "invoice_cancellations_cause_check" CHECK ("cause" in ('invoice_cancellation', 'reservation_cancellation', 'customer_withdrawal'));--> statement-breakpoint
ALTER TABLE "invoice_cancellations" DROP CONSTRAINT "invoice_cancellations_email_check", ADD CONSTRAINT "invoice_cancellations_email_check" CHECK (("source" = 'customer-withdrawal' and "actor_account_email" is null) or ("source" <> 'customer-withdrawal' and "actor_account_email" is not null and btrim("actor_account_email") <> ''));--> statement-breakpoint
ALTER TABLE "invoice_cancellations" DROP CONSTRAINT "invoice_cancellations_source_check", ADD CONSTRAINT "invoice_cancellations_source_check" CHECK ("source" in ('admin-ui', 'dhw-cli', 'assistant', 'customer-withdrawal'));--> statement-breakpoint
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
