import type { EmailDeliveryId } from "@deskohub/email";
import type {
  InvoiceEmailDeliveryAudience,
  InvoiceEmailDeliveryFailureCode,
  InvoiceEmailSendFailureCode,
} from "@deskohub/workspace-domain/features/accounting/invoice-email-delivery";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import {
  and,
  eq,
  gt,
  isNotNull,
  isNull,
  lt,
  ne,
  not,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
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

/** A claim on an invoice email, which the customer can ask to be sent again. */
export interface InvoiceEmailClaim extends InvoiceDeliveryClaim {
  /**
   * Whether the claim sends a resend the customer asked for. The resend keeps
   * one attempt number until it is accepted, so the number names it.
   */
  readonly resend: boolean;
}

export interface ClaimedInvoiceDelivery extends InvoiceDelivery {
  readonly attemptNumber: number;
  /** Whether the claim was for a resend; the original email otherwise. */
  readonly resend?: boolean;
}

export interface AcceptedInvoiceDelivery extends ClaimedInvoiceDelivery {
  readonly providerDeliveryId: EmailDeliveryId;
  readonly acceptedAt: Temporal.Instant;
}

export interface FailedInvoiceDelivery extends ClaimedInvoiceDelivery {
  readonly failureCode: InvoiceEmailSendFailureCode;
}

const unsettledResend: InvoiceEmailDeliveryFailureCode = "resend_unsettled";

/**
 * Claims and settles the deliveries of one ledger table: the original invoice
 * emails or the cancellation notices. A delivery is sent only by the holder
 * of its claim. A claim ends when it is settled or its lease expires, and
 * only the latest attempt can settle it; a resend's attempts share one number,
 * so any of them can. Whether a delivery may be claimed at all, such as only
 * for a live invoice, is the caller's to decide first, in the same
 * transaction.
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

  /** Whether the delivery's own code says that it owes a resend. */
  const isMarkedResend = (): SQL<boolean> =>
    sql<boolean>`coalesce(starts_with(${table.failureCode}, 'resend_'), false)`;

  /**
   * The number of the resend an unsettled delivery owes, or null when it owes
   * the original email. The previous release marked no resend, but its rows
   * still tell. Its claim of a resend kept the earlier acceptance's provider
   * ID. Its retry of a failed resend cleared that ID and took the next number,
   * so that number is at least 3; a second attempt without the ID is the
   * original's, whose first attempt was accepted late.
   */
  const owedResendNumber = (): SQL =>
    sql`case
      when ${isMarkedResend()} or ${isNotNull(table.providerDeliveryId)} then ${table.attemptCount}
      when ${isNotNull(table.acceptedAt)} and ${gt(table.attemptCount, 2)} then ${table.attemptCount} - 1
    end`;

  /**
   * Matches the delivery while the claimed attempt is still its latest. The
   * original and a resend that took over its expired claim share a number.
   */
  const isHeldClaim = (claimed: ClaimedInvoiceDelivery) =>
    and(
      isDelivery(claimed),
      eq(table.state, "processing"),
      eq(table.attemptCount, claimed.attemptNumber),
      claimed.resend ? undefined : not(isMarkedResend())
    );

  /**
   * Matches the delivery until the claimed send is settled. Every attempt at
   * one resend sends the same email, so the first acceptance settles it, even
   * after another attempt at it failed.
   */
  const isOpenFor = (claimed: ClaimedInvoiceDelivery) =>
    claimed.resend
      ? and(
          isDelivery(claimed),
          ne(table.state, "accepted"),
          eq(table.attemptCount, claimed.attemptNumber)
        )
      : isHeldClaim(claimed);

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
     * Claims the email the customer is still owed, as `claim` does, whether
     * that is the original or a resend that failed or was abandoned.
     */
    claimOwed: Effect.fn("InvoiceDeliveryLedger.claimOwed")(function* (
      invoiceId: InvoiceId
    ) {
      const now = Temporal.Now.instant();
      const owedResend = owedResendNumber();
      const [claimed] = yield* db
        .insert(table)
        .values({
          invoiceId,
          audience: "customer",
          state: "processing",
          attemptCount: 1,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [table.invoiceId, table.audience],
          set: {
            state: "processing",
            attemptCount: sql`coalesce(${owedResend}, ${table.attemptCount} + 1)`,
            failureCode: sql`case when ${owedResend} is not null then ${unsettledResend} end`,
            updatedAt: now,
          },
          setWhere: or(eq(table.state, "failed"), isStaleClaim()),
        })
        .returning({
          attemptNumber: table.attemptCount,
          resend: isMarkedResend(),
        });
      return claimed ?? null;
    }),

    /**
     * Claims a resend the customer asks for, which an accepted delivery
     * allows too. After an acceptance it is a new resend with the next
     * number. Otherwise it is another attempt at the one already owed, or the
     * first since the original failed, and keeps the number: the provider's
     * idempotency key is derived from it.
     */
    claimResend: Effect.fn("InvoiceDeliveryLedger.claimResend")(function* (
      invoiceId: InvoiceId
    ) {
      const now = Temporal.Now.instant();
      const [claimed] = yield* db
        .insert(table)
        .values({
          invoiceId,
          audience: "customer",
          state: "processing",
          attemptCount: 1,
          failureCode: unsettledResend,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [table.invoiceId, table.audience],
          set: {
            state: "processing",
            attemptCount: sql`case when ${eq(table.state, "accepted")} then ${table.attemptCount} + 1 else coalesce(${owedResendNumber()}, ${table.attemptCount}) end`,
            failureCode: unsettledResend,
            updatedAt: now,
          },
          setWhere: or(
            eq(table.state, "accepted"),
            eq(table.state, "failed"),
            isStaleClaim()
          ),
        })
        .returning({ attemptNumber: table.attemptCount });
      return claimed ? { ...claimed, resend: true } : null;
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
        .where(isOpenFor(accepted))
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
          failureCode: failed.resend
            ? `resend_${failed.failureCode}`
            : failed.failureCode,
          updatedAt: Temporal.Now.instant(),
        })
        .where(isHeldClaim(failed));
    }),
  };
};
