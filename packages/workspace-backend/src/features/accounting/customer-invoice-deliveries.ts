import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { InvoiceNumber } from "@deskohub/workspace-domain/features/accounting/invoice";
import type { InvoiceEmailDeliveryState } from "@deskohub/workspace-domain/features/accounting/invoice-email-delivery";
import { and, asc, eq } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import { invoiceEmailDeliveries, invoices } from "../../db/schema";
import {
  readLimitSentinel,
  requireWithinReadLimit,
} from "../../shared/backend/read-limit";

/**
 * The state of one invoice email sent to the customer. The operator's
 * internal copy, the attempt count, the failure code and the provider's
 * delivery id are not part of it.
 */
export interface CustomerInvoiceDelivery {
  readonly invoiceNumber: InvoiceNumber;
  readonly state: InvoiceEmailDeliveryState;
  readonly createdAt: Temporal.Instant;
  readonly acceptedAt: Temporal.Instant | null;
}

/**
 * The customer-audience emails of one Dotypos customer's invoices, oldest
 * first; more than `limit` fails with `ReadLimitExceededError`.
 */
export const listCustomerInvoiceDeliveries = Effect.fn(
  "listCustomerInvoiceDeliveries"
)(function* (input: {
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly limit: number;
}) {
  const { db } = yield* WorkspaceDatabase;
  const rows: readonly CustomerInvoiceDelivery[] = yield* db
    .select({
      invoiceNumber: invoices.invoiceNumber,
      state: invoiceEmailDeliveries.state,
      createdAt: invoiceEmailDeliveries.createdAt,
      acceptedAt: invoiceEmailDeliveries.acceptedAt,
    })
    .from(invoiceEmailDeliveries)
    .innerJoin(invoices, eq(invoiceEmailDeliveries.invoiceId, invoices.id))
    .where(
      and(
        eq(invoices.dotyposCustomerId, input.dotyposCustomerId),
        eq(invoiceEmailDeliveries.audience, "customer")
      )
    )
    .orderBy(
      asc(invoiceEmailDeliveries.createdAt),
      asc(invoiceEmailDeliveries.id)
    )
    .limit(readLimitSentinel(input.limit));
  return yield* requireWithinReadLimit(rows, input.limit);
});
