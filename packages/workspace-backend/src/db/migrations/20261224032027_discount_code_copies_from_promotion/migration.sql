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
