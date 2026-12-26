import type { EmailDeliveryId } from "@deskohub/email";
import type { CorrectiveDocumentId } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import type {
  InvoiceEmailDeliveryAudience,
  InvoiceEmailDeliveryFailureCode,
  InvoiceEmailSendFailureCode,
} from "@deskohub/workspace-domain/features/accounting/invoice-email-delivery";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import {
  and,
  eq,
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
  invoicePartialCreditNoticeDeliveries,
} from "../../db/schema";

/** How long a claimed delivery stays processing before another worker may reclaim it. */
const deliveryProcessingLease = { minutes: 1 } as const;

/** The email an invoice owes one audience. */
interface InvoiceDelivery {
  readonly invoiceId: InvoiceId;
  readonly audience: InvoiceEmailDeliveryAudience;
}

/** The email a partial credit note owes one audience. */
interface PartialCreditDelivery {
  readonly partialCreditId: CorrectiveDocumentId;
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
  /** Whether an invoice email's claim is for a resend, as the claim says. */
  readonly resend?: boolean;
}

export interface AcceptedInvoiceDelivery extends ClaimedInvoiceDelivery {
  readonly providerDeliveryId: EmailDeliveryId;
  readonly acceptedAt: Temporal.Instant;
}

export interface FailedInvoiceDelivery extends ClaimedInvoiceDelivery {
  readonly failureCode: InvoiceEmailSendFailureCode;
}

export interface ClaimedPartialCreditDelivery extends PartialCreditDelivery {
  readonly attemptNumber: number;
}

export interface AcceptedPartialCreditDelivery
  extends ClaimedPartialCreditDelivery {
  readonly providerDeliveryId: EmailDeliveryId;
  readonly acceptedAt: Temporal.Instant;
}

export interface FailedPartialCreditDelivery
  extends ClaimedPartialCreditDelivery {
  readonly failureCode: InvoiceEmailSendFailureCode;
}

const unsettledOriginal: InvoiceEmailDeliveryFailureCode = "original_unsettled";
const unsettledResend: InvoiceEmailDeliveryFailureCode = "resend_unsettled";

/**
 * Claims and settles the deliveries of one invoice-keyed ledger table: the
 * original invoice emails or the full-cancellation notices. A delivery is sent
 * only by the holder of its claim. A claim ends when it is settled or its lease
 * expires, and only the latest attempt can settle it; a resend's attempts share
 * one number, so any of them can. Whether a delivery may be claimed at all,
 * such as only for a live invoice, is the caller's to decide first, in the same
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

  /** Whether the delivery's own code says which email it owes. */
  const isMarked = (owed: "original" | "resend"): SQL<boolean> =>
    sql<boolean>`coalesce(starts_with(${table.failureCode}, ${`${owed}_`}), false)`;

  /**
   * Whether an unsettled delivery owes a resend, not the original email. A row
   * the previous release wrote doesn't say, so it owes a resend too: under the
   * original's key the provider could answer that it accepted the email
   * without mailing one. A second copy is better than a false "accepted".
   */
  const owesResend = (): SQL => sql`(not ${isMarked("original")})`;

  /** Whether the delivery failed, or its claim outlived its lease. */
  const isRetryable = () => or(eq(table.state, "failed"), isStaleClaim());

  /** Claims a delivery's first attempt, or, where allowed, another one. */
  const upsertClaim = (
    delivery: InvoiceDelivery,
    input: {
      readonly firstFailureCode?: InvoiceEmailDeliveryFailureCode;
      readonly next: {
        readonly attemptCount: SQL;
        readonly failureCode: InvoiceEmailDeliveryFailureCode | SQL | null;
        readonly providerDeliveryId?: null;
      };
      readonly allowed: SQL | undefined;
    }
  ) => {
    const now = Temporal.Now.instant();
    return db
      .insert(table)
      .values({
        ...delivery,
        state: "processing",
        attemptCount: 1,
        failureCode: input.firstFailureCode,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [table.invoiceId, table.audience],
        // An earlier acceptance stays recorded: the email was sent.
        set: { ...input.next, state: "processing", updatedAt: now },
        setWhere: input.allowed,
      })
      .returning({
        attemptNumber: table.attemptCount,
        resend: isMarked("resend"),
      });
  };

  /**
   * Matches the delivery while the claimed attempt is still its latest. The
   * original and a resend that took over its expired claim share a number.
   */
  const isHeldClaim = (claimed: ClaimedInvoiceDelivery) =>
    and(
      isDelivery(claimed),
      eq(table.state, "processing"),
      eq(table.attemptCount, claimed.attemptNumber),
      claimed.resend ? undefined : not(isMarked("resend"))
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

    claim: Effect.fn("InvoiceDeliveryLedger.claim")(function* (
      delivery: InvoiceDelivery
    ) {
      const [claimed] = yield* upsertClaim(delivery, {
        next: {
          attemptCount: sql`${table.attemptCount} + 1`,
          providerDeliveryId: null,
          failureCode: null,
        },
        allowed: isRetryable(),
      });
      return claimed ? { attemptNumber: claimed.attemptNumber } : null;
    }),

    claimOwed: Effect.fn("InvoiceDeliveryLedger.claimOwed")(function* (
      invoiceId: InvoiceId
    ) {
      const [claimed] = yield* upsertClaim(
        { invoiceId, audience: "customer" },
        {
          firstFailureCode: unsettledOriginal,
          next: {
            attemptCount: sql`case when ${owesResend()} then ${table.attemptCount} else ${table.attemptCount} + 1 end`,
            failureCode: sql`case when ${owesResend()} then ${unsettledResend} else ${unsettledOriginal} end`,
          },
          allowed: isRetryable(),
        }
      );
      return claimed ?? null;
    }),

    claimResend: Effect.fn("InvoiceDeliveryLedger.claimResend")(function* (
      invoiceId: InvoiceId
    ) {
      const [claimed] = yield* upsertClaim(
        { invoiceId, audience: "customer" },
        {
          firstFailureCode: unsettledResend,
          next: {
            attemptCount: sql`case when ${eq(table.state, "accepted")} then ${table.attemptCount} + 1 else ${table.attemptCount} end`,
            failureCode: unsettledResend,
          },
          allowed: or(eq(table.state, "accepted"), isRetryable()),
        }
      );
      return claimed ?? null;
    }),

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
      if (!accepted.resend) {
        const [owedOriginal] = yield* db
          .update(table)
          .set({
            state: sql`case when ${eq(table.state, "failed")} then 'accepted' else ${table.state} end`,
            failureCode: sql`case when ${ne(table.state, "failed")} then ${table.failureCode} end`,
            providerDeliveryId: accepted.providerDeliveryId,
            acceptedAt: accepted.acceptedAt,
          })
          .where(and(isDelivery(accepted), isMarked("original")))
          .returning({ id: table.id });
        if (owedOriginal) return;
      }
      yield* db
        .update(table)
        .set({ acceptedAt: accepted.acceptedAt })
        .where(and(isDelivery(accepted), isNull(table.acceptedAt)));
    }),

    markFailed: Effect.fn("InvoiceDeliveryLedger.markFailed")(function* (
      failed: FailedInvoiceDelivery
    ) {
      const wasAccepted = sql`(${isMarked("original")} and ${isNotNull(table.providerDeliveryId)})`;
      yield* db
        .update(table)
        .set({
          state: sql`case when ${wasAccepted} then 'accepted' else 'failed' end`,
          failureCode: sql`case
            when ${wasAccepted} then null
            when ${isMarked("resend")} then ${`resend_${failed.failureCode}`}
            when ${isMarked("original")} then ${`original_${failed.failureCode}`}
            else ${failed.failureCode}
          end`,
          updatedAt: Temporal.Now.instant(),
        })
        .where(isHeldClaim(failed));
    }),
  };
};

/**
 * Claims and settles the deliveries of the partial-credit notice ledger table,
 * using the same lease, claim, acceptance, and retry semantics as
 * `makeInvoiceDeliveryLedger`.
 */
export const makePartialCreditNoticeLedger = (
  db: WorkspaceDatabaseClient,
  table: typeof invoicePartialCreditNoticeDeliveries
) => {
  const isStaleClaim = (): SQL =>
    sql`(${eq(table.state, "processing")} and ${lt(
      table.updatedAt,
      Temporal.Now.instant().subtract(deliveryProcessingLease)
    )})`;

  const isDelivery = ({ audience, partialCreditId }: PartialCreditDelivery) =>
    and(
      eq(table.partialCreditId, partialCreditId),
      eq(table.audience, audience)
    );

  const isRetryable = () => or(eq(table.state, "failed"), isStaleClaim());

  const isHeldClaim = (claimed: ClaimedPartialCreditDelivery) =>
    and(
      isDelivery(claimed),
      eq(table.state, "processing"),
      eq(table.attemptCount, claimed.attemptNumber)
    );

  return {
    isStaleClaim,

    claimNew: Effect.fn("PartialCreditNoticeLedger.claimNew")(
      function* (input: {
        readonly partialCreditId: CorrectiveDocumentId;
        readonly audiences: readonly InvoiceEmailDeliveryAudience[];
        readonly claimedAt: Temporal.Instant;
      }) {
        return yield* db
          .insert(table)
          .values(
            input.audiences.map((audience) => ({
              partialCreditId: input.partialCreditId,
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
      }
    ),

    claim: Effect.fn("PartialCreditNoticeLedger.claim")(function* (
      delivery: PartialCreditDelivery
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
          target: [table.partialCreditId, table.audience],
          set: {
            attemptCount: sql`${table.attemptCount} + 1`,
            providerDeliveryId: null,
            failureCode: null,
            state: "processing",
            updatedAt: now,
          },
          setWhere: isRetryable(),
        })
        .returning({ attemptNumber: table.attemptCount });
      return claimed ? { attemptNumber: claimed.attemptNumber } : null;
    }),

    markAccepted: Effect.fn("PartialCreditNoticeLedger.markAccepted")(
      function* (accepted: AcceptedPartialCreditDelivery) {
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
        yield* db
          .update(table)
          .set({ acceptedAt: accepted.acceptedAt })
          .where(and(isDelivery(accepted), isNull(table.acceptedAt)));
      }
    ),

    markFailed: Effect.fn("PartialCreditNoticeLedger.markFailed")(function* (
      failed: FailedPartialCreditDelivery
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
