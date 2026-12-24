import type { OrderFulfillmentState } from "@deskohub/workspace-domain/features/order/order";
import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { orders, type paymentAttempts } from "../../../db/schema";

/**
 * The fulfillment states of a paid pass purchase that still owes its buyer the
 * confirmation or the invoice emails. The scheduled reconciliation sends them
 * until none is owed.
 */
export const unfinishedPassFulfillmentStates = [
  "not_started",
  "awaiting_delivery",
] as const satisfies readonly OrderFulfillmentState[];

/** Whether the scheduled reconciliation still sends this payment's invoice. */
export const isPassInvoiceStillSent = Effect.fn("isPassInvoiceStillSent")(
  function* (paymentAttemptId: (typeof paymentAttempts.$inferSelect)["id"]) {
    const { db } = yield* WorkspaceDatabase;
    const [unfinished] = yield* db
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(
          eq(orders.activePaymentAttemptId, paymentAttemptId),
          eq(orders.kind, "pass-purchase"),
          eq(orders.paymentState, "paid"),
          inArray(orders.fulfillmentState, unfinishedPassFulfillmentStates)
        )
      );
    return unfinished !== undefined;
  }
);
