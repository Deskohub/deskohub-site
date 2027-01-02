import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { sql } from "drizzle-orm";
import { index, integer, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { instant } from "../instant";

/**
 * The accounts whose PostHog person is still to be deleted, one row each. A
 * row is written in the transaction that tombstones the account or records
 * its opt-out, and deleted once the person is gone or the account consents
 * again. It holds the account ID alone: whether the person still has to go is
 * read from the account and its consent ledger when the work runs.
 *
 * `account_id` names a `customer_accounts` row without a foreign key. The
 * check would make an opt-out wait for a simultaneous deletion's account row
 * while that deletion waits for the opt-out's row here. Account records are
 * never removed, so the ID can't dangle.
 */
export const analyticsPersonAnonymisations = pgTable(
  "analytics_person_anonymisations",
  {
    accountId: text("account_id").primaryKey().$type<CustomerAccountId>(),
    /**
     * Changes with every new request, so finishing the work of an earlier
     * one leaves a later one waiting.
     */
    requestId: uuid("request_id").notNull().default(sql`gen_random_uuid()`),
    requestedAt: instant("requested_at").notNull(),
    nextAttemptAt: instant("next_attempt_at").notNull(),
    attemptCount: integer("attempt_count").notNull().default(0),
  },
  (t) => [index("analytics_person_anonymisations_due_idx").on(t.nextAttemptAt)]
);
