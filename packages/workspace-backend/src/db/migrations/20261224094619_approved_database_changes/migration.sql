-- The running release locks bookings and bank transfers in both orders, so
-- waiting for one of these tables while holding another can deadlock. Take
-- every lock at once without waiting, and let go and retry while one is busy.
DO $$
BEGIN
	FOR attempt IN 1..600 LOOP
		BEGIN
			LOCK TABLE "email_campaign_automation_schedule_fires" IN SHARE ROW EXCLUSIVE MODE NOWAIT;
			LOCK TABLE
				"email_campaign_automation_preview_rows",
				"administration_actions",
				"workspace_reservations",
				"reservation_audit_events",
				"fio_payment_settlements"
			IN ACCESS EXCLUSIVE MODE NOWAIT;
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			PERFORM pg_sleep(0.1);
		END;
	END LOOP;
	RAISE lock_not_available USING MESSAGE = 'The tables stayed busy for a minute. Nothing was changed; run the migration again.';
END;
$$;
--> statement-breakpoint
-- Lets a discount code be inserted without its copies of the promotion's
-- fields. The copies then come from the promotion, for releases that still
-- read them. An insert or update that names the copies behaves as before.
CREATE OR REPLACE FUNCTION "sync_discount_code_to_promotion"() RETURNS trigger AS $$
BEGIN
	IF pg_trigger_depth() > 1 THEN
		RETURN NEW;
	END IF;

	IF TG_OP = 'INSERT' AND NEW."code" IS NULL AND NEW."enabled" IS NULL THEN
		SELECT "code", "enabled", "valid_from", "valid_until", "updated_at"
		INTO NEW."code", NEW."enabled", NEW."valid_from", NEW."valid_until", NEW."updated_at"
		FROM "promotion_codes"
		WHERE "id" = NEW."promotion_code_id" AND "kind" = 'discount';
		RETURN NEW;
	END IF;

	IF NEW."promotion_code_id" IS NULL THEN
		NEW."promotion_code_id" := NEW."id";
	END IF;

	INSERT INTO "promotion_codes" (
		"id", "kind", "code", "enabled", "valid_from", "valid_until", "created_at", "updated_at"
	) VALUES (
		NEW."promotion_code_id", 'discount', NEW."code", NEW."enabled", NEW."valid_from", NEW."valid_until", NEW."created_at", NEW."updated_at"
	)
	ON CONFLICT ("id") DO UPDATE SET
		"code" = EXCLUDED."code",
		"enabled" = EXCLUDED."enabled",
		"valid_from" = EXCLUDED."valid_from",
		"valid_until" = EXCLUDED."valid_until",
		"updated_at" = EXCLUDED."updated_at"
	WHERE "promotion_codes"."kind" = 'discount'
		AND ROW(
			"promotion_codes"."code",
			"promotion_codes"."enabled",
			"promotion_codes"."valid_from",
			"promotion_codes"."valid_until",
			"promotion_codes"."updated_at"
		) IS DISTINCT FROM ROW(
			EXCLUDED."code",
			EXCLUDED."enabled",
			EXCLUDED."valid_from",
			EXCLUDED."valid_until",
			EXCLUDED."updated_at"
		);

	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TABLE "email_campaign_automation_fire_addresses" (
	"campaign_id" text,
	"fire_at" timestamp with time zone,
	"dotypos_customer_id" text,
	"address_key" text NOT NULL,
	CONSTRAINT "email_campaign_automation_fire_addresses_pkey" PRIMARY KEY("campaign_id","fire_at","dotypos_customer_id")
);
--> statement-breakpoint
CREATE INDEX "email_campaign_automation_fire_addresses_key_idx" ON "email_campaign_automation_fire_addresses" ("address_key");
--> statement-breakpoint
ALTER TABLE "email_campaign_automation_fire_addresses" ADD CONSTRAINT "email_campaign_automation_fire_addresses_fire_fk" FOREIGN KEY ("campaign_id","fire_at") REFERENCES "email_campaign_automation_schedule_fires"("campaign_id","fire_at") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "email_campaign_automation_preview_rows" ADD COLUMN "address_key" text;
--> statement-breakpoint
ALTER TABLE "administration_actions" ADD COLUMN "changed_record_id" text;
--> statement-breakpoint
ALTER TABLE "administration_actions" DROP CONSTRAINT "administration_actions_outcome_check", ADD CONSTRAINT "administration_actions_outcome_check" CHECK ("outcome" in ('started', 'succeeded', 'pending', 'replayed', 'failed', 'defect', 'interrupted'));
--> statement-breakpoint
ALTER TABLE "workspace_reservations" ADD COLUMN "dotypos_cancellation_seen_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "reservation_audit_events" ADD COLUMN "cancelled_in_time" boolean;
--> statement-breakpoint
ALTER TABLE "fio_payment_settlements" DROP CONSTRAINT "fio_payment_settlements_reference_check", ADD CONSTRAINT "fio_payment_settlements_reference_check" CHECK (("order_id" is null) = ("payment_attempt_id" is null)
        and ("disposition" in ('discrepancy', 'refunded') or "order_id" is not null)
        and ("order_id" is null or "variable_symbol" is not null));
