-- Release this only once 20261224094619_approved_database_changes is live in
-- production, never together with it. All pending migrations run in one
-- transaction, and that one locks every booking until the transaction ends.
--
-- Nothing may issue, move or cancel a door code between the backfill and the
-- triggers. The running release holds a code's row while it waits for its
-- booking, so don't queue behind it: let go and retry while the table is busy.
-- Reads continue. If an earlier migration already wrote in this transaction,
-- its locks can't be let go, and that request may be waiting for them: try once
-- and fail, which undoes both migrations.
DO $$
DECLARE
	attempts integer := CASE WHEN pg_current_xact_id_if_assigned() IS NULL THEN 600 ELSE 1 END;
BEGIN
	FOR attempt IN 1..attempts LOOP
		BEGIN
			LOCK TABLE "reservation_access_grants" IN EXCLUSIVE MODE NOWAIT;
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			IF attempt < attempts THEN
				PERFORM pg_sleep(0.1);
			END IF;
		END;
	END LOOP;
	RAISE lock_not_available USING MESSAGE = 'reservation_access_grants is busy. Nothing was changed; run the migration again.';
END;
$$;
--> statement-breakpoint
CREATE TABLE "reservation_access_pins" (
	"id" text PRIMARY KEY DEFAULT uuid_generate_v7(),
	"grant_id" text NOT NULL,
	"device_id" text NOT NULL,
	"provider_credential_id" text NOT NULL,
	"access_name" text NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"retired_at" timestamp with time zone,
	"retirement_reason" text,
	CONSTRAINT "reservation_access_pins_validity_check" CHECK ("valid_until" > "valid_from"),
	CONSTRAINT "reservation_access_pins_retirement_check" CHECK (("retired_at" is null) = ("retirement_reason" is null)),
	CONSTRAINT "reservation_access_pins_retirement_reason_check" CHECK ("retirement_reason" in ('booking_moved', 'booking_cancelled', 'lock_changed', 'issue_unclear'))
);
--> statement-breakpoint
CREATE INDEX "reservation_access_pins_grant_idx" ON "reservation_access_pins" ("grant_id","issued_at");--> statement-breakpoint
CREATE UNIQUE INDEX "reservation_access_pins_current_unique_idx" ON "reservation_access_pins" ("grant_id") WHERE "retired_at" is null;--> statement-breakpoint
ALTER TABLE "reservation_access_pins" ADD CONSTRAINT "reservation_access_pins_XJMZvBzIDIsF_fkey" FOREIGN KEY ("grant_id") REFERENCES "reservation_access_grants"("id") ON DELETE CASCADE;
--> statement-breakpoint
-- Why a PIN went out of use, from what the grant that held it became.
CREATE FUNCTION "reservation_access_pin_retirement_reason"("state" text, "failure_code" text) RETURNS text AS $$
	SELECT CASE
		WHEN "failure_code" = 'dotypos_reservation_cancelled' THEN 'booking_cancelled'
		WHEN "failure_code" = 'reservation_access_device_changed' THEN 'lock_changed'
		WHEN "failure_code" IN ('issued_credential_storage_failed', 'stale_provisioning', 'provider_outcome_ambiguous') THEN 'issue_unclear'
		WHEN "failure_code" IS NULL AND "state" = 'expired' THEN 'booking_cancelled'
		ELSE 'booking_moved'
	END;
$$ LANGUAGE sql IMMUTABLE;
--> statement-breakpoint
-- The PIN each grant holds or held last. Replaced ones left no trace. The lock
-- accepts a PIN for whole Prague hours, which are whole UTC hours too, and
-- never from before the hour it was requested in.
INSERT INTO "reservation_access_pins" (
	"grant_id", "device_id", "provider_credential_id", "access_name",
	"valid_from", "valid_until", "issued_at", "retired_at", "retirement_reason"
)
SELECT
	"id",
	"device_id",
	"provider_credential_id",
	coalesce("access_name", left('Deskohub ' || "workspace_reservation_id", 60)),
	CASE WHEN "requested_hour" < "end_hour" THEN greatest("start_hour", "requested_hour") ELSE "start_hour" END,
	"end_hour",
	"issued_at",
	CASE WHEN "state" <> 'issued' THEN coalesce("failed_at", "updated_at") END,
	CASE WHEN "state" <> 'issued' THEN "reservation_access_pin_retirement_reason"("state", "failure_code") END
FROM (
	SELECT
		*,
		date_trunc('hour', "access_starts_at", 'UTC') AS "start_hour",
		date_trunc('hour', coalesce("provisioning_started_at", "issued_at"), 'UTC') AS "requested_hour",
		date_trunc('hour', "access_ends_at" + interval '1 hour' - interval '1 microsecond', 'UTC') AS "end_hour"
	FROM "reservation_access_grants"
	WHERE "provider_credential_id" IS NOT NULL AND "issued_at" IS NOT NULL
) AS "held";
--> statement-breakpoint
-- Records what a release that doesn't know the table does to a PIN. A release
-- that does writes the row first, so this finds nothing left to do.
CREATE FUNCTION "record_reservation_access_pin"() RETURNS trigger AS $$
DECLARE
	"requested_hour" timestamptz := date_trunc('hour', coalesce(NEW."provisioning_started_at", NEW."issued_at"), 'UTC');
	"start_hour" timestamptz := date_trunc('hour', NEW."access_starts_at", 'UTC');
	"end_hour" timestamptz := date_trunc('hour', NEW."access_ends_at" + interval '1 hour' - interval '1 microsecond', 'UTC');
BEGIN
	IF NEW."state" = 'issued' THEN
		INSERT INTO "reservation_access_pins" (
			"grant_id", "device_id", "provider_credential_id", "access_name",
			"valid_from", "valid_until", "issued_at"
		) VALUES (
			NEW."id",
			NEW."device_id",
			NEW."provider_credential_id",
			coalesce(NEW."access_name", left('Deskohub ' || NEW."workspace_reservation_id", 60)),
			CASE WHEN "requested_hour" < "end_hour" THEN greatest("start_hour", "requested_hour") ELSE "start_hour" END,
			"end_hour",
			NEW."issued_at"
		)
		ON CONFLICT ("grant_id") WHERE "retired_at" IS NULL DO NOTHING;
	ELSE
		UPDATE "reservation_access_pins"
		SET
			"retired_at" = now(),
			"retirement_reason" = "reservation_access_pin_retirement_reason"(NEW."state", NEW."failure_code")
		WHERE "grant_id" = NEW."id" AND "retired_at" IS NULL;
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "reservation_access_grants_record_pin"
AFTER INSERT OR UPDATE OF "state" ON "reservation_access_grants"
FOR EACH ROW EXECUTE FUNCTION "record_reservation_access_pin"();
--> statement-breakpoint
-- The booked start is the one to keep where an early release stored another
-- access start beside it.
UPDATE "reservation_access_grants"
SET "access_starts_at" = "reservation_starts_at"
WHERE "access_starts_at" <> "reservation_starts_at" AND "reservation_starts_at" < "access_ends_at";
--> statement-breakpoint
-- Fills the second copy of the start for releases that still read it. This
-- release never names it, and earlier ones write both copies alike.
CREATE FUNCTION "copy_reservation_access_start"() RETURNS trigger AS $$
BEGIN
	NEW."reservation_starts_at" := NEW."access_starts_at";
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "reservation_access_grants_copy_start"
BEFORE INSERT OR UPDATE OF "access_starts_at", "reservation_starts_at" ON "reservation_access_grants"
FOR EACH ROW EXECUTE FUNCTION "copy_reservation_access_start"();
