SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "customer_replaced_marketing_consents" (
	"id" text PRIMARY KEY DEFAULT uuid_generate_v7(),
	"dotypos_customer_id" text NOT NULL,
	"document_hash" text NOT NULL,
	"locale" text NOT NULL,
	"granted_at" timestamp with time zone NOT NULL,
	"withdrawn_at" timestamp with time zone,
	"grant_source" text,
	"replaced_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "customer_replaced_marketing_consents_customer_idx" ON "customer_replaced_marketing_consents" ("dotypos_customer_id","replaced_at");--> statement-breakpoint
-- Copies a consent before a new grant replaces it. It lives in the database
-- because the previous release keeps writing consents while this one rolls out
-- and after a rollback. A withdrawal changes no grant, so it copies nothing.
CREATE FUNCTION "keep_replaced_marketing_consent"()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
	INSERT INTO "customer_replaced_marketing_consents" (
		"dotypos_customer_id",
		"document_hash",
		"locale",
		"granted_at",
		"withdrawn_at",
		"grant_source",
		"replaced_at"
	)
	VALUES (
		OLD."dotypos_customer_id",
		OLD."document_hash",
		OLD."locale",
		OLD."granted_at",
		OLD."withdrawn_at",
		OLD."grant_source",
		NEW."granted_at"
	);
	RETURN NULL;
END
$function$;--> statement-breakpoint
CREATE TRIGGER "customer_marketing_consents_keep_replaced"
AFTER UPDATE ON "customer_marketing_consents"
FOR EACH ROW
WHEN (
	(OLD."granted_at", OLD."document_hash", OLD."locale", OLD."grant_source")
		IS DISTINCT FROM
		(NEW."granted_at", NEW."document_hash", NEW."locale", NEW."grant_source")
	OR (OLD."withdrawn_at" IS NOT NULL AND NEW."withdrawn_at" IS NULL)
)
EXECUTE FUNCTION "keep_replaced_marketing_consent"();--> statement-breakpoint
CREATE FUNCTION "reject_replaced_marketing_consent_update"()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
	RAISE EXCEPTION 'Replaced marketing consents are append-only'
		USING ERRCODE = '23514';
END
$function$;--> statement-breakpoint
CREATE TRIGGER "customer_replaced_marketing_consents_append_only"
BEFORE UPDATE ON "customer_replaced_marketing_consents"
FOR EACH STATEMENT
EXECUTE FUNCTION "reject_replaced_marketing_consent_update"();--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
