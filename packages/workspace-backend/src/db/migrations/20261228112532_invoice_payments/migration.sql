CREATE TABLE "invoice_payments" (
	"invoice_id" text PRIMARY KEY,
	"paid_on" date NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"actor_account_id" text,
	"actor_account_email" text NOT NULL,
	"source" text NOT NULL,
	CONSTRAINT "invoice_payments_email_check" CHECK (btrim("actor_account_email") <> ''),
	CONSTRAINT "invoice_payments_source_check" CHECK ("source" in ('admin-ui', 'dhw-cli', 'assistant'))
);
--> statement-breakpoint
ALTER TABLE "invoice_payments" ADD CONSTRAINT "invoice_payments_invoice_id_invoices_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id");--> statement-breakpoint
ALTER TABLE "invoice_payments" ADD CONSTRAINT "invoice_payments_actor_account_id_user_id_fkey" FOREIGN KEY ("actor_account_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;