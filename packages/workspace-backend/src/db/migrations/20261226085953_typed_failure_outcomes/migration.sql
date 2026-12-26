-- Release this only once every earlier migration is live, never together with
-- another that locks bookings: all pending migrations run in one transaction.
--
-- The running release locks bookings and payment attempts in both orders, so
-- waiting for one of these tables while holding the other can deadlock. Take
-- both at once without waiting, and let go and retry while one is busy. If an
-- earlier migration already wrote in this transaction, its locks can't be let
-- go: try once and fail, which undoes both migrations.
DO $$
DECLARE
	attempts integer := CASE WHEN pg_current_xact_id_if_assigned() IS NULL THEN 600 ELSE 1 END;
BEGIN
	FOR attempt IN 1..attempts LOOP
		BEGIN
			LOCK TABLE "workspace_reservations", "payment_attempts" IN ACCESS EXCLUSIVE MODE NOWAIT;
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			IF attempt < attempts THEN
				PERFORM pg_sleep(0.1);
			END IF;
		END;
	END LOOP;
	RAISE lock_not_available USING MESSAGE = 'Bookings or payment attempts are busy. Nothing was changed; run the migration again.';
END;
$$;
--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "unpaid_outcome" text;
--> statement-breakpoint
ALTER TABLE "workspace_reservations" ADD COLUMN "hold_outcome" text;
--> statement-breakpoint
ALTER TABLE "workspace_reservations" ADD COLUMN "fulfillment_email_failed" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_unpaid_outcome_check" CHECK ("unpaid_outcome" in ('request_not_sent', 'fallback_eligible', 'bank_step_unfinished', 'abandoned'));
--> statement-breakpoint
ALTER TABLE "workspace_reservations" ADD CONSTRAINT "workspace_reservations_hold_outcome_check" CHECK ("hold_outcome" in ('unconfirmed', 'replaced', 'left_for_staff', 'entry_pack_unavailable', 'creation_expired', 'cancellation_owed', 'payment_abandoned', 'payment_unconfirmed', 'ambiguous', 'rejected', 'given_away'));
--> statement-breakpoint
-- Everything below that reads a code serves releases that write only codes:
-- the one running during this release, and one gone back to. Drop the two
-- triggers and their functions once no such release can run again.
--
-- What each code stood for when the outcomes were added. Never change these to
-- follow a renamed code: a writer that names the outcome doesn't need them.
CREATE FUNCTION "hold_outcome_of_failure_code"("code" text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
	SELECT CASE "code"
		WHEN 'dotypos_create_unconfirmed' THEN 'unconfirmed'
		WHEN 'dotypos_create_unconfirmed_replaced' THEN 'replaced'
		WHEN 'dotypos_create_unconfirmed_staff' THEN 'left_for_staff'
		WHEN 'entry_pack_unavailable' THEN 'entry_pack_unavailable'
		WHEN 'team_table_creation_expired' THEN 'creation_expired'
		WHEN 'entry_pack_attach_failed_cancel_failed' THEN 'cancellation_owed'
		WHEN 'payment_abandoned_after_provider_cutoff' THEN 'payment_abandoned'
		WHEN 'payment_outcome_unconfirmed_before_cleanup' THEN 'payment_unconfirmed'
		WHEN 'ambiguous_pass_day_hold' THEN 'ambiguous'
		WHEN 'rejected_pass_day_hold' THEN 'rejected'
		WHEN 'given_away_pass_day' THEN 'given_away'
	END
$$;
--> statement-breakpoint
CREATE FUNCTION "unpaid_outcome_of_failure_code"("code" text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
	SELECT CASE "code"
		WHEN 'nexi_hpp_request_not_sent' THEN 'request_not_sent'
		WHEN 'workspace_e2e_nexi_fallback_eligible' THEN 'fallback_eligible'
		WHEN 'payment_unfinished_at_bank_step' THEN 'bank_step_unfinished'
		WHEN 'payment_abandoned_after_provider_cutoff' THEN 'abandoned'
	END
$$;
--> statement-breakpoint
-- Whether a release that writes only codes ever stored this one on a booking
-- or a payment attempt.
CREATE FUNCTION "is_known_failure_code"("code" text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
	SELECT "code" IS NULL
		OR "hold_outcome_of_failure_code"("code") IS NOT NULL
		OR "unpaid_outcome_of_failure_code"("code") IS NOT NULL
		OR "code" ~ '^(admin|withdrawal|late_payment|nexi|mock|fio|hpp)_'
		OR "code" IN (
			'dotypos_cancel_failed',
			'checkout_supersession_cancel_failed',
			'attach_failed_cancel_failed',
			'local_cancellation_failed',
			'reservation_expired_before_reuse',
			'public_payment_window_expired',
			'payment_money_returned',
			'payment_abandoned',
			'payment_not_verifiable_before_cleanup',
			'provider_order_abandoned'
		)
$$;
--> statement-breakpoint
-- Staff's forced cancellation, from before causes were recorded or while a
-- forced claim still kept the cause of the release it took over. A customer's
-- withdrawal is forced as well and keeps its own cause.
UPDATE "workspace_reservations"
SET "cancellation_cause" = 'operator'
WHERE "failure_code" = 'admin_forced_payment_cancellation'
	AND "cancellation_cause" IS DISTINCT FROM 'operator'
	AND "cancellation_cause" IS DISTINCT FROM 'customer_withdrawal';
--> statement-breakpoint
-- A code nobody knows gets the outcome that neither releases nor rebooks:
-- Dotypos may hold the booking, or staff have to look at it.
UPDATE "workspace_reservations"
SET "hold_outcome" = CASE
	WHEN "is_known_failure_code"("failure_code") THEN "hold_outcome_of_failure_code"("failure_code")
	WHEN "reservation_state" = 'creating_hold' AND "pass_id" IS NOT NULL THEN 'ambiguous'
	WHEN "reservation_state" = 'creating_hold' THEN 'unconfirmed'
	WHEN "reservation_state" = 'held' AND "payment_state" = 'pending' THEN 'payment_unconfirmed'
	WHEN "reservation_state" IN ('cancelling', 'cancellation_failed') THEN 'left_for_staff'
END
WHERE "failure_code" IS NOT NULL;
--> statement-breakpoint
UPDATE "workspace_reservations"
SET "fulfillment_email_failed" = true
WHERE "fulfillment_failure_code" = 'fulfillment_email_failed';
--> statement-breakpoint
UPDATE "payment_attempts"
SET "unpaid_outcome" = "unpaid_outcome_of_failure_code"("failure_code")
WHERE "unpaid_outcome_of_failure_code"("failure_code") IS NOT NULL;
--> statement-breakpoint
-- A writer that changes the outcome has chosen it. One that changes only the
-- code gets the outcome the code stood for, and an unknown code, which only a
-- release that names outcomes can write, changes nothing.
CREATE FUNCTION "derive_reservation_outcomes"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'INSERT' THEN
		NEW."hold_outcome" := coalesce(NEW."hold_outcome", "hold_outcome_of_failure_code"(NEW."failure_code"));
		NEW."fulfillment_email_failed" := NEW."fulfillment_email_failed"
			OR NEW."fulfillment_failure_code" IS NOT DISTINCT FROM 'fulfillment_email_failed';
		RETURN NEW;
	END IF;

	IF NEW."failure_code" IS DISTINCT FROM OLD."failure_code"
		AND NEW."hold_outcome" IS NOT DISTINCT FROM OLD."hold_outcome"
		AND "is_known_failure_code"(NEW."failure_code")
	THEN
		NEW."hold_outcome" := "hold_outcome_of_failure_code"(NEW."failure_code");
	END IF;

	IF NEW."fulfillment_failure_code" IS DISTINCT FROM OLD."fulfillment_failure_code"
		AND NEW."fulfillment_email_failed" = OLD."fulfillment_email_failed"
		AND (NEW."fulfillment_failure_code" IS NULL
			OR NEW."fulfillment_failure_code" IN (
				'fulfillment_email_failed',
				'fulfillment_access_failed',
				'fulfillment_order_load_failed',
				'fulfillment_claim_failed',
				'fulfillment_completion_failed',
				'dotypos_reservation_failed',
				'dotypos_reservation_unfulfillable',
				'invoice_processing_failed'
			))
	THEN
		NEW."fulfillment_email_failed" := NEW."fulfillment_failure_code" IS NOT DISTINCT FROM 'fulfillment_email_failed';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "workspace_reservations_derive_outcomes"
BEFORE INSERT OR UPDATE OF "failure_code", "fulfillment_failure_code"
ON "workspace_reservations"
FOR EACH ROW EXECUTE FUNCTION "derive_reservation_outcomes"();
--> statement-breakpoint
CREATE FUNCTION "derive_payment_attempt_outcome"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'INSERT' THEN
		NEW."unpaid_outcome" := coalesce(NEW."unpaid_outcome", "unpaid_outcome_of_failure_code"(NEW."failure_code"));
	ELSIF NEW."failure_code" IS DISTINCT FROM OLD."failure_code"
		AND NEW."unpaid_outcome" IS NOT DISTINCT FROM OLD."unpaid_outcome"
		AND "is_known_failure_code"(NEW."failure_code")
	THEN
		NEW."unpaid_outcome" := "unpaid_outcome_of_failure_code"(NEW."failure_code");
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "payment_attempts_derive_outcome"
BEFORE INSERT OR UPDATE OF "failure_code"
ON "payment_attempts"
FOR EACH ROW EXECUTE FUNCTION "derive_payment_attempt_outcome"();
