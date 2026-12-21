ALTER TABLE "fio_account_polls" ADD COLUMN "health_status" text;--> statement-breakpoint
ALTER TABLE "fio_account_polls" ADD COLUMN "health_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "fio_account_polls" ADD COLUMN "consecutive_poll_failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "fio_account_polls" ADD CONSTRAINT "fio_account_polls_health_status_check" CHECK (("health_status" is null and "health_checked_at" is null) or ("health_status" in ('healthy', 'unhealthy') and "health_checked_at" is not null));--> statement-breakpoint
ALTER TABLE "fio_account_polls" ADD CONSTRAINT "fio_account_polls_consecutive_poll_failures_check" CHECK ("consecutive_poll_failures" >= 0);