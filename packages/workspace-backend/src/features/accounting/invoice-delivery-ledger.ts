import type { EmailDeliveryId } from "@deskohub/email";
import type {
  InvoiceEmailDeliveryAudience,
  InvoiceEmailDeliveryFailureCode,
} from "@deskohub/workspace-domain/features/accounting/invoice-email-delivery";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { and, eq, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { WorkspaceDatabaseClient } from "../../db/database.service";
import type {
  invoiceCancellationNoticeDeliveries,
  invoiceEmailDeliveries,
} from "../../db/schema";

/** How long a claimed delivery stays processing before another worker may reclaim it. */
const deliveryProcessingLease = { minutes: 1 } as const;

/** The email an invoice owes one audience. */
interface InvoiceDelivery {
  readonly invoiceId: InvoiceId;
  readonly audience: InvoiceEmailDeliveryAudience;
}

/** The right to send a delivery once; its attempt number settles it. */
export interface InvoiceDeliveryClaim {
  readonly attemptNumber: number;
}

export interface ClaimedInvoiceDelivery extends InvoiceDelivery {
  readonly attemptNumber: number;
}

export interface AcceptedInvoiceDelivery extends ClaimedInvoiceDelivery {
  readonly providerDeliveryId: EmailDeliveryId;
  readonly acceptedAt: Temporal.Instant;
}

export interface FailedInvoiceDelivery extends ClaimedInvoiceDelivery {
  readonly failureCode: InvoiceEmailDeliveryFailureCode;
}

/**
 * Claims and settles the deliveries of one ledger table: the original invoice
 * emails or the cancellation notices. A delivery is sent only by the holder
 * of its claim. A claim ends when it is settled or its lease expires, and
 * only the latest attempt can settle it. Whether a delivery may be claimed at
 * all, such as only for a live invoice, is the caller's to decide first, in
 * the same transaction.
 */
export const makeInvoiceDeliveryLedger = (
  db: WorkspaceDatabaseClient,
  table:
    | typeof invoiceEmailDeliveries
    | typeof invoiceCancellationNoticeDeliveries
) => {
  /** Matches a processing delivery whose claim outlived its lease. */
  const isStaleClaim = (): SQL =>
    sql`(${eq(table.state, "processing")} and ${lt(
      table.updatedAt,
      Temporal.Now.instant().subtract(deliveryProcessingLease)
    )})`;

  const isDelivery = ({ audience, invoiceId }: InvoiceDelivery) =>
    and(eq(table.invoiceId, invoiceId), eq(table.audience, audience));

  /** Matches the delivery while the claimed attempt is still its latest. */
  const isHeldClaim = (claimed: ClaimedInvoiceDelivery) =>
    and(
      isDelivery(claimed),
      eq(table.state, "processing"),
      eq(table.attemptCount, claimed.attemptNumber)
    );

  return {
    isStaleClaim,

    /** Claims deliveries the invoice has never had, all at `claimedAt`. */
    claimNew: Effect.fn("InvoiceDeliveryLedger.claimNew")(function* (input: {
      readonly invoiceId: InvoiceId;
      readonly audiences: readonly InvoiceEmailDeliveryAudience[];
      readonly claimedAt: Temporal.Instant;
    }) {
      return yield* db
        .insert(table)
        .values(
          input.audiences.map((audience) => ({
            invoiceId: input.invoiceId,
            audience,
            state: "processing" as const,
            attemptCount: 1,
            updatedAt: input.claimedAt,
          }))
        )
        .returning({
          audience: table.audience,
          attemptNumber: table.attemptCount,
        });
    }),

    /**
     * Claims a delivery's first attempt, or another after a failure or an
     * expired lease. `null` when it was accepted or another worker holds it.
     */
    claim: Effect.fn("InvoiceDeliveryLedger.claim")(function* (
      delivery: InvoiceDelivery
    ) {
      const now = Temporal.Now.instant();
      const [claimed] = yield* db
        .insert(table)
        .values({
          ...delivery,
          state: "processing",
          attemptCount: 1,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [table.invoiceId, table.audience],
          set: {
            state: "processing",
            attemptCount: sql`${table.attemptCount} + 1`,
            providerDeliveryId: null,
            failureCode: null,
            // An earlier acceptance stays recorded: the email was sent.
            updatedAt: now,
          },
          setWhere: or(eq(table.state, "failed"), isStaleClaim()),
        })
        .returning({ attemptNumber: table.attemptCount });
      return claimed ?? null;
    }),

    /**
     * Claims an explicit resend, which an accepted delivery allows too. A
     * stale claim keeps its attempt number, because the resend's provider
     * idempotency key is derived from it.
     */
    claimResend: Effect.fn("InvoiceDeliveryLedger.claimResend")(function* (
      delivery: InvoiceDelivery
    ) {
      const now = Temporal.Now.instant();
      const [claimed] = yield* db
        .insert(table)
        .values({
          ...delivery,
          state: "processing",
          attemptCount: 1,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [table.invoiceId, table.audience],
          set: {
            state: "processing",
            attemptCount: sql`case when ${table.state} = 'processing' then ${table.attemptCount} else ${table.attemptCount} + 1 end`,
            failureCode: null,
            updatedAt: now,
          },
          setWhere: or(
            eq(table.state, "accepted"),
            eq(table.state, "failed"),
            isStaleClaim()
          ),
        })
        .returning({ attemptNumber: table.attemptCount });
      return claimed ?? null;
    }),

    /**
     * Settles the claimed attempt as accepted. An attempt another claim has
     * superseded leaves that claim alone and still records that the email was
     * accepted.
     */
    markAccepted: Effect.fn("InvoiceDeliveryLedger.markAccepted")(function* (
      accepted: AcceptedInvoiceDelivery
    ) {
      const [settled] = yield* db
        .update(table)
        .set({
          state: "accepted",
          providerDeliveryId: accepted.providerDeliveryId,
          failureCode: null,
          acceptedAt: accepted.acceptedAt,
          updatedAt: accepted.acceptedAt,
        })
        .where(isHeldClaim(accepted))
        .returning({ id: table.id });
      if (settled) return;
      // Another claim superseded the attempt; the email still went out.
      yield* db
        .update(table)
        .set({ acceptedAt: accepted.acceptedAt })
        .where(and(isDelivery(accepted), isNull(table.acceptedAt)));
    }),

    /** Settles the claimed attempt as failed, unless it was superseded. */
    markFailed: Effect.fn("InvoiceDeliveryLedger.markFailed")(function* (
      failed: FailedInvoiceDelivery
    ) {
      yield* db
        .update(table)
        .set({
          state: "failed",
          failureCode: failed.failureCode,
          updatedAt: Temporal.Now.instant(),
        })
        .where(isHeldClaim(failed));
    }),
  };
};
