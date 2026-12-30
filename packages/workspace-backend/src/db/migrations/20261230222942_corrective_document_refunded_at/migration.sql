ALTER TABLE "corrective_documents" ADD COLUMN "refunded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "invoice_partial_credits" ADD COLUMN "refunded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "refund_operation_count" integer;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "refunded_at_source" text;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_refund_operation_count_check" CHECK ("refund_operation_count" is null or ("refunded_amount_value" is not null and "refund_operation_count" > 0));--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_refunded_at_source_check" CHECK ("refunded_at_source" is null or ("refunded_at" is not null and "refunded_at_source" in ('provider', 'recorded')));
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
		AND NEW.refunded_at IS NOT DISTINCT FROM OLD.refunded_at
	THEN
		RETURN NEW;
	END IF;
	RAISE EXCEPTION 'issued partial credit notes are immutable' USING ERRCODE = '55000';
END;
$$;
-- ============================================================================
-- HAND-WRITTEN SQL END
-- ============================================================================