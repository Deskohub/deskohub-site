SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Every server that can still write discount codes uses promotion_codes and
-- promotion_code_customers directly. Drop the five sync trigger functions with
-- CASCADE so their triggers go before the copied table and columns.
DROP FUNCTION "sync_legacy_discount_code_customer"() CASCADE;--> statement-breakpoint
DROP FUNCTION "sync_promotion_discount_code_customer"() CASCADE;--> statement-breakpoint
DROP FUNCTION "sync_discount_code_to_promotion"() CASCADE;--> statement-breakpoint
DROP FUNCTION "delete_discount_promotion"() CASCADE;--> statement-breakpoint
DROP FUNCTION "sync_promotion_to_discount_code"() CASCADE;--> statement-breakpoint
DROP TABLE "discount_code_customers";--> statement-breakpoint
ALTER TABLE "discount_codes" DROP CONSTRAINT "discount_codes_code_check";--> statement-breakpoint
ALTER TABLE "discount_codes" DROP CONSTRAINT "discount_codes_valid_window_check";--> statement-breakpoint
DROP INDEX "discount_codes_code_unique_idx";--> statement-breakpoint
ALTER TABLE "discount_codes" DROP COLUMN "code";--> statement-breakpoint
ALTER TABLE "discount_codes" DROP COLUMN "enabled";--> statement-breakpoint
ALTER TABLE "discount_codes" DROP COLUMN "valid_from";--> statement-breakpoint
ALTER TABLE "discount_codes" DROP COLUMN "valid_until";--> statement-breakpoint
ALTER TABLE "discount_codes" DROP COLUMN "updated_at";--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
