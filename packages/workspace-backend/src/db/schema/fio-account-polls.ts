import { sql } from "drizzle-orm";
import {
  check,
  date,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

export type FioAccountHealthStatus = "healthy" | "unhealthy";

export const fioAccountPolls = pgTable(
  "fio_account_polls",
  {
    accountKey: text("account_key").primaryKey(),
    firstDemandDate: date("first_demand_date").notNull(),
    coveredThrough: date("covered_through"),
    deliveryId: uuid("delivery_id"),
    deliveryExpiresAt: timestamp("delivery_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    readId: uuid("read_id"),
    readNotBefore: timestamp("read_not_before", {
      withTimezone: true,
      mode: "date",
    }),
    healthStatus: text("health_status").$type<FioAccountHealthStatus>(),
    healthCheckedAt: timestamp("health_checked_at", {
      withTimezone: true,
      mode: "date",
    }),
    consecutivePollFailures: integer("consecutive_poll_failures")
      .notNull()
      .default(0),
  },
  (t) => [
    check(
      "fio_account_polls_health_status_check",
      sql`(${t.healthStatus} is null and ${t.healthCheckedAt} is null) or (${t.healthStatus} in ('healthy', 'unhealthy') and ${t.healthCheckedAt} is not null)`
    ),
    check(
      "fio_account_polls_consecutive_poll_failures_check",
      sql`${t.consecutivePollFailures} >= 0`
    ),
  ]
);
