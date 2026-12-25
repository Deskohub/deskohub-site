SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Every server that can still write Nexi events names only provider_event_id.
DROP TRIGGER "webhook_events_nexi_event_id_mirror" ON "webhook_events";--> statement-breakpoint
DROP FUNCTION "mirror_nexi_webhook_event_id"();--> statement-breakpoint
ALTER TABLE "webhook_events" DROP CONSTRAINT "webhook_events_event_id_unique";--> statement-breakpoint
ALTER TABLE "webhook_events" DROP CONSTRAINT "webhook_events_legacy_event_id_check";--> statement-breakpoint
ALTER TABLE "webhook_events" DROP COLUMN "event_id";--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
