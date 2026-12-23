-- Automation versions stay immutable, with one exception: a version that
-- holds its own text may hand it to a library email, once and changing
-- nothing else. The campaign text move checks that the email says the same.
CREATE OR REPLACE FUNCTION reject_automation_version_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
	-- "trigger_kind" is generated from "flow" and not computed yet here.
	moved constant text[] := ARRAY['content', 'email_id', 'frozen_email_version_id', 'trigger_kind'];
BEGIN
	IF TG_OP = 'UPDATE' THEN
		IF OLD."email_id" IS NULL AND OLD."content" <> '{}'::jsonb
			AND NEW."email_id" IS NOT NULL AND NEW."content" = '{}'::jsonb
			AND to_jsonb(NEW) - moved = to_jsonb(OLD) - moved
		THEN
			RETURN NEW;
		END IF;
	END IF;
	RAISE EXCEPTION 'automation versions are immutable' USING ERRCODE = '55000';
END;
$$;
