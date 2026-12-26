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
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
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

interface LedgerDeliveryTable {
  readonly table: PgTable;
  readonly id: AnyPgColumn;
  readonly targetId: AnyPgColumn;
  readonly audience: AnyPgColumn;
  readonly state: AnyPgColumn;
  readonly attemptCount: AnyPgColumn;
  readonly providerDeliveryId: AnyPgColumn;
  readonly failureCode: AnyPgColumn;
  readonly acceptedAt: AnyPgColumn;
  readonly updatedAt: AnyPgColumn;
}

type LedgerTargetRow =
  | { readonly invoiceId: InvoiceId }
  | { readonly partialCreditId: CorrectiveDocumentId };

interface CoreDelivery<Id extends string> {
  readonly targetId: Id;
  readonly audience: InvoiceEmailDeliveryAudience;
}

interface CoreClaimedDelivery<Id extends string> extends CoreDelivery<Id> {
  readonly attemptNumber: number;
  readonly resend?: boolean;
}

interface CoreAcceptedDelivery<Id extends string>
  extends CoreClaimedDelivery<Id> {
  readonly providerDeliveryId: EmailDeliveryId;
  readonly acceptedAt: Temporal.Instant;
}

interface CoreFailedDelivery<Id extends string>
  extends CoreClaimedDelivery<Id> {
  readonly failureCode: InvoiceEmailSendFailureCode;
}

/**
 * Shared claim, lease, acceptance, and failure core for every invoice and
 * corrective-notice delivery ledger table. Callers bind the table and its
 * target foreign-key column so every table follows identical lease and
 * idempotency rules.
 */
const makeDeliveryLedgerCore = <Id extends string>(input: {
  readonly db: WorkspaceDatabaseClient;
  readonly columns: LedgerDeliveryTable;
  readonly insertTarget: (targetId: Id) => LedgerTargetRow;
  readonly tracePrefix: string;
}) => {
  const { db, columns, insertTarget, tracePrefix } = input;

  /** Matches a processing delivery whose claim outlived its lease. */
  const isStaleClaim = (): SQL =>
    sql`(${eq(columns.state, "processing")} and ${lt(
      columns.updatedAt,
      Temporal.Now.instant().subtract(deliveryProcessingLease)
    )})`;

  const isDelivery = ({ audience, targetId }: CoreDelivery<Id>) =>
    and(eq(columns.targetId, targetId), eq(columns.audience, audience));

  /** Whether the delivery's own code says which email it owes. */
  const isMarked = (owed: "original" | "resend"): SQL<boolean> =>
    sql<boolean>`coalesce(starts_with(${columns.failureCode}, ${`${owed}_`}), false)`;

  /**
   * Whether an unsettled delivery owes a resend, not the original email. A row
   * the previous release wrote doesn't say, so it owes a resend too: under the
   * original's key the provider could answer that it accepted the email
   * without mailing one. A second copy is better than a false "accepted".
   */
  const owesResend = (): SQL => sql`(not ${isMarked("original")})`;

  /** Whether the delivery failed, or its claim outlived its lease. */
  const isRetryable = () => or(eq(columns.state, "failed"), isStaleClaim());

  /** Claims a delivery's first attempt, or, where allowed, another one. */
  const upsertClaim = (
    delivery: CoreDelivery<Id>,
    options: {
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
      .insert(columns.table)
      .values({
        ...insertTarget(delivery.targetId),
        audience: delivery.audience,
        state: "processing",
        attemptCount: 1,
        failureCode: options.firstFailureCode,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [columns.targetId, columns.audience],
        // An earlier acceptance stays recorded: the email was sent.
        set: { ...options.next, state: "processing", updatedAt: now },
        setWhere: options.allowed,
      })
      .returning({
        attemptNumber: columns.attemptCount,
        resend: isMarked("resend"),
      });
  };

  /**
   * Matches the delivery while the claimed attempt is still its latest. The
   * original and a resend that took over its expired claim share a number.
   */
  const isHeldClaim = (claimed: CoreClaimedDelivery<Id>) =>
    and(
      isDelivery(claimed),
      eq(columns.state, "processing"),
      eq(columns.attemptCount, claimed.attemptNumber),
      claimed.resend ? undefined : not(isMarked("resend"))
    );

  /**
   * Matches the delivery until the claimed send is settled. Every attempt at
   * one resend sends the same email, so the first acceptance settles it, even
   * after another attempt at it failed.
   */
  const isOpenFor = (claimed: CoreClaimedDelivery<Id>) =>
    claimed.resend
      ? and(
          isDelivery(claimed),
          ne(columns.state, "accepted"),
          eq(columns.attemptCount, claimed.attemptNumber)
        )
      : isHeldClaim(claimed);

  const claimNew = Effect.fn(`${tracePrefix}.claimNew`)(function* (args: {
    readonly targetId: Id;
    readonly audiences: readonly InvoiceEmailDeliveryAudience[];
    readonly claimedAt: Temporal.Instant;
  }) {
    const rows = yield* db
      .insert(columns.table)
      .values(
        args.audiences.map((audience) => ({
          ...insertTarget(args.targetId),
          audience,
          state: "processing",
          attemptCount: 1,
          updatedAt: args.claimedAt,
        }))
      )
      .returning({
        audience: columns.audience,
        attemptNumber: columns.attemptCount,
      });
    return rows.map((row) => ({
      audience: row.audience === "customer" ? "customer" : "internal",
      attemptNumber: Number(row.attemptNumber),
    })) satisfies Array<{
      readonly audience: InvoiceEmailDeliveryAudience;
      readonly attemptNumber: number;
    }>;
  });

  const claim = Effect.fn(`${tracePrefix}.claim`)(function* (
    delivery: CoreDelivery<Id>
  ) {
    const [claimed] = yield* upsertClaim(delivery, {
      next: {
        attemptCount: sql`${columns.attemptCount} + 1`,
        providerDeliveryId: null,
        failureCode: null,
      },
      allowed: isRetryable(),
    });
    return claimed ? { attemptNumber: Number(claimed.attemptNumber) } : null;
  });

  const markAccepted = Effect.fn(`${tracePrefix}.markAccepted`)(function* (
    accepted: CoreAcceptedDelivery<Id>
  ) {
    const [settled] = yield* db
      .update(columns.table)
      .set({
        state: "accepted",
        providerDeliveryId: accepted.providerDeliveryId,
        failureCode: null,
        acceptedAt: accepted.acceptedAt,
        updatedAt: accepted.acceptedAt,
      })
      .where(isOpenFor(accepted))
      .returning({ id: columns.id });
    if (settled) return;
    if (!accepted.resend) {
      const [owedOriginal] = yield* db
        .update(columns.table)
        .set({
          state: sql`case when ${eq(columns.state, "failed")} then 'accepted' else ${columns.state} end`,
          failureCode: sql`case when ${ne(columns.state, "failed")} then ${columns.failureCode} end`,
          providerDeliveryId: accepted.providerDeliveryId,
          acceptedAt: accepted.acceptedAt,
        })
        .where(and(isDelivery(accepted), isMarked("original")))
        .returning({ id: columns.id });
      if (owedOriginal) return;
    }
    yield* db
      .update(columns.table)
      .set({ acceptedAt: accepted.acceptedAt })
      .where(and(isDelivery(accepted), isNull(columns.acceptedAt)));
  });

  const markFailed = Effect.fn(`${tracePrefix}.markFailed`)(function* (
    failed: CoreFailedDelivery<Id>
  ) {
    const wasAccepted = sql`(${isMarked("original")} and ${isNotNull(columns.providerDeliveryId)})`;
    yield* db
      .update(columns.table)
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
  });

  return {
    isStaleClaim,
    isRetryable,
    owesResend,
    upsertClaim,
    claimNew,
    claim,
    markAccepted,
    markFailed,
  };
};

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
  const core = makeDeliveryLedgerCore<InvoiceId>({
    db,
    columns: {
      table,
      id: table.id,
      targetId: table.invoiceId,
      audience: table.audience,
      state: table.state,
      attemptCount: table.attemptCount,
      providerDeliveryId: table.providerDeliveryId,
      failureCode: table.failureCode,
      acceptedAt: table.acceptedAt,
      updatedAt: table.updatedAt,
    },
    insertTarget: (invoiceId) => ({ invoiceId }),
    tracePrefix: "InvoiceDeliveryLedger",
  });

  return {
    isStaleClaim: core.isStaleClaim,

    claimNew: (input: {
      readonly invoiceId: InvoiceId;
      readonly audiences: readonly InvoiceEmailDeliveryAudience[];
      readonly claimedAt: Temporal.Instant;
    }) =>
      core.claimNew({
        targetId: input.invoiceId,
        audiences: input.audiences,
        claimedAt: input.claimedAt,
      }),

    claim: (delivery: InvoiceDelivery) =>
      core.claim({
        targetId: delivery.invoiceId,
        audience: delivery.audience,
      }),

    claimOwed: Effect.fn("InvoiceDeliveryLedger.claimOwed")(function* (
      invoiceId: InvoiceId
    ) {
      const [claimed] = yield* core.upsertClaim(
        { targetId: invoiceId, audience: "customer" },
        {
          firstFailureCode: unsettledOriginal,
          next: {
            attemptCount: sql`case when ${core.owesResend()} then ${table.attemptCount} else ${table.attemptCount} + 1 end`,
            failureCode: sql`case when ${core.owesResend()} then ${unsettledResend} else ${unsettledOriginal} end`,
          },
          allowed: core.isRetryable(),
        }
      );
      return claimed
        ? {
            attemptNumber: Number(claimed.attemptNumber),
            resend: claimed.resend,
          }
        : null;
    }),

    claimResend: Effect.fn("InvoiceDeliveryLedger.claimResend")(function* (
      invoiceId: InvoiceId
    ) {
      const [claimed] = yield* core.upsertClaim(
        { targetId: invoiceId, audience: "customer" },
        {
          firstFailureCode: unsettledResend,
          next: {
            attemptCount: sql`case when ${eq(table.state, "accepted")} then ${table.attemptCount} + 1 else ${table.attemptCount} end`,
            failureCode: unsettledResend,
          },
          allowed: or(eq(table.state, "accepted"), core.isRetryable()),
        }
      );
      return claimed
        ? {
            attemptNumber: Number(claimed.attemptNumber),
            resend: claimed.resend,
          }
        : null;
    }),

    markAccepted: (accepted: AcceptedInvoiceDelivery) =>
      core.markAccepted({
        targetId: accepted.invoiceId,
        audience: accepted.audience,
        attemptNumber: accepted.attemptNumber,
        resend: accepted.resend,
        providerDeliveryId: accepted.providerDeliveryId,
        acceptedAt: accepted.acceptedAt,
      }),

    markFailed: (failed: FailedInvoiceDelivery) =>
      core.markFailed({
        targetId: failed.invoiceId,
        audience: failed.audience,
        attemptNumber: failed.attemptNumber,
        resend: failed.resend,
        failureCode: failed.failureCode,
      }),
  };
};

/**
 * Claims and settles the deliveries of the partial-credit notice ledger table
 * through the same shared delivery ledger core as `makeInvoiceDeliveryLedger`.
 */
export const makePartialCreditNoticeLedger = (
  db: WorkspaceDatabaseClient,
  table: typeof invoicePartialCreditNoticeDeliveries
) => {
  const core = makeDeliveryLedgerCore<CorrectiveDocumentId>({
    db,
    columns: {
      table,
      id: table.id,
      targetId: table.partialCreditId,
      audience: table.audience,
      state: table.state,
      attemptCount: table.attemptCount,
      providerDeliveryId: table.providerDeliveryId,
      failureCode: table.failureCode,
      acceptedAt: table.acceptedAt,
      updatedAt: table.updatedAt,
    },
    insertTarget: (partialCreditId) => ({ partialCreditId }),
    tracePrefix: "PartialCreditNoticeLedger",
  });

  return {
    isStaleClaim: core.isStaleClaim,

    claimNew: (input: {
      readonly partialCreditId: CorrectiveDocumentId;
      readonly audiences: readonly InvoiceEmailDeliveryAudience[];
      readonly claimedAt: Temporal.Instant;
    }) =>
      core.claimNew({
        targetId: input.partialCreditId,
        audiences: input.audiences,
        claimedAt: input.claimedAt,
      }),

    claim: (delivery: PartialCreditDelivery) =>
      core.claim({
        targetId: delivery.partialCreditId,
        audience: delivery.audience,
      }),

    markAccepted: (accepted: AcceptedPartialCreditDelivery) =>
      core.markAccepted({
        targetId: accepted.partialCreditId,
        audience: accepted.audience,
        attemptNumber: accepted.attemptNumber,
        providerDeliveryId: accepted.providerDeliveryId,
        acceptedAt: accepted.acceptedAt,
      }),

    markFailed: (failed: FailedPartialCreditDelivery) =>
      core.markFailed({
        targetId: failed.partialCreditId,
        audience: failed.audience,
        attemptNumber: failed.attemptNumber,
        failureCode: failed.failureCode,
      }),
  };
};
