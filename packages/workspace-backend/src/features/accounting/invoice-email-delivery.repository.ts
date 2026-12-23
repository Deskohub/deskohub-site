import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { InvoiceNumber } from "@deskohub/workspace-domain/features/accounting/invoice";
import type {
  InvoiceDeliveryStatus,
  InvoiceDeliverySummary,
  InvoiceEmailDeliveryAudience,
  InvoiceEmailDeliveryState,
} from "@deskohub/workspace-domain/features/accounting/invoice-email-delivery";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  invoiceCancellations,
  invoiceEmailDeliveries,
  invoiceEmailDeliveryAudiences,
  invoices,
} from "../../db/schema";
import type { DatabaseQueryError } from "../../db/sql-constraint";
import {
  type ReadLimitExceededError,
  readLimitSentinel,
  requireWithinReadLimit,
} from "../../shared/backend/read-limit";
import {
  type AcceptedInvoiceDelivery,
  type FailedInvoiceDelivery,
  type InvoiceEmailClaim,
  makeInvoiceDeliveryLedger,
} from "./invoice-delivery-ledger";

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

export interface IInvoiceEmailDeliveryRepository {
  /**
   * Claims the invoice email the audience is owed: a first claim, or another
   * attempt after a failure or an expired lease. What the customer is owed is
   * the original, or a resend they asked for that never went out. `null` when
   * it was accepted or another worker holds it; `cancelled` when the invoice
   * is cancelled. Admission waits for a cancellation of the invoice in
   * progress.
   */
  readonly claim: (input: {
    readonly invoiceId: InvoiceId;
    readonly audience: InvoiceEmailDeliveryAudience;
  }) => Effect.Effect<
    InvoiceEmailClaim | "cancelled" | null,
    DatabaseQueryError
  >;
  /** Claims an explicit customer resend, admitted like `claim`. */
  readonly claimResend: (input: {
    readonly invoiceId: InvoiceId;
  }) => Effect.Effect<
    InvoiceEmailClaim | "cancelled" | null,
    DatabaseQueryError
  >;
  /**
   * Records the claimed attempt as accepted. An attempt another claim has
   * superseded still records that the email was accepted (`sentTo`).
   */
  readonly markAccepted: (
    accepted: AcceptedInvoiceDelivery & InvoiceEmailClaim
  ) => Effect.Effect<void, EffectDrizzleQueryError>;
  readonly markFailed: (
    failed: FailedInvoiceDelivery & InvoiceEmailClaim
  ) => Effect.Effect<void, EffectDrizzleQueryError>;
  /**
   * The customer-audience deliveries of the Dotypos customer's invoices,
   * oldest first, scoped by the invoice's own customer column. Fails with
   * `ReadLimitExceededError`, returning no rows, when there are more than
   * `limit`.
   */
  readonly listForCustomer: (input: {
    readonly dotyposCustomerId: DotyposCustomerId;
    readonly limit: number;
  }) => Effect.Effect<
    readonly CustomerInvoiceDelivery[],
    EffectDrizzleQueryError | ReadLimitExceededError
  >;
  /** Summarizes every requested invoice, including one with no delivery yet. */
  readonly status: (
    invoiceIds: readonly InvoiceId[]
  ) => Effect.Effect<
    ReadonlyMap<InvoiceId, InvoiceDeliverySummary>,
    EffectDrizzleQueryError
  >;
}

export class InvoiceEmailDeliveryRepository extends Context.Service<
  InvoiceEmailDeliveryRepository,
  IInvoiceEmailDeliveryRepository
>()("@deskohub-workspace/accounting/InvoiceEmailDeliveryRepository") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;

      const ledger = makeInvoiceDeliveryLedger(db, invoiceEmailDeliveries);

      /**
       * Admits a claim only while the invoice is not cancelled. The share lock
       * waits for a cancellation that holds the invoice row, so a claim either
       * lands before it (and the cancellation sees the email in flight) or
       * sees it.
       */
      const admitUncancelled = <A, E>(
        invoiceId: InvoiceId,
        claim: Effect.Effect<A, E>
      ) =>
        transaction(
          Effect.gen(function* () {
            const [invoice] = yield* db
              .select({ id: invoices.id })
              .from(invoices)
              .where(eq(invoices.id, invoiceId))
              .limit(1)
              .for("share");
            // An unknown invoice fails the claim's foreign key.
            if (!invoice) return yield* claim;
            const [cancellation] = yield* db
              .select({ invoiceId: invoiceCancellations.invoiceId })
              .from(invoiceCancellations)
              .where(eq(invoiceCancellations.invoiceId, invoiceId))
              .limit(1);
            if (cancellation) return "cancelled" as const;
            return yield* claim;
          })
        );

      return {
        claim: Effect.fn("InvoiceEmailDeliveryRepository.claim")(function* ({
          audience,
          invoiceId,
        }) {
          return yield* admitUncancelled(
            invoiceId,
            audience === "customer"
              ? ledger.claimOwed(invoiceId)
              : ledger
                  .claim({ audience, invoiceId })
                  .pipe(
                    Effect.map((claim) => claim && { ...claim, resend: false })
                  )
          );
        }),
        claimResend: Effect.fn("InvoiceEmailDeliveryRepository.claimResend")(
          function* ({ invoiceId }) {
            return yield* admitUncancelled(
              invoiceId,
              ledger.claimResend(invoiceId)
            );
          }
        ),
        markAccepted: Effect.fn("InvoiceEmailDeliveryRepository.markAccepted")(
          ledger.markAccepted
        ),
        markFailed: Effect.fn("InvoiceEmailDeliveryRepository.markFailed")(
          ledger.markFailed
        ),
        listForCustomer: Effect.fn(
          "InvoiceEmailDeliveryRepository.listForCustomer"
        )(function* ({ dotyposCustomerId, limit }) {
          const rows: readonly CustomerInvoiceDelivery[] = yield* db
            .select({
              invoiceNumber: invoices.invoiceNumber,
              state: invoiceEmailDeliveries.state,
              createdAt: invoiceEmailDeliveries.createdAt,
              acceptedAt: invoiceEmailDeliveries.acceptedAt,
            })
            .from(invoiceEmailDeliveries)
            .innerJoin(
              invoices,
              eq(invoiceEmailDeliveries.invoiceId, invoices.id)
            )
            .where(
              and(
                eq(invoices.dotyposCustomerId, dotyposCustomerId),
                eq(invoiceEmailDeliveries.audience, "customer")
              )
            )
            .orderBy(
              asc(invoiceEmailDeliveries.createdAt),
              asc(invoiceEmailDeliveries.id)
            )
            .limit(readLimitSentinel(limit));
          return yield* requireWithinReadLimit(rows, limit);
        }),
        status: Effect.fn("InvoiceEmailDeliveryRepository.status")(
          function* (invoiceIds) {
            const rows =
              invoiceIds.length === 0
                ? []
                : yield* db
                    .select({
                      invoiceId: invoiceEmailDeliveries.invoiceId,
                      audience: invoiceEmailDeliveries.audience,
                      state: invoiceEmailDeliveries.state,
                      acceptedAt: invoiceEmailDeliveries.acceptedAt,
                      stale: sql<boolean>`${ledger.isStaleClaim()}`,
                    })
                    .from(invoiceEmailDeliveries)
                    .where(
                      inArray(invoiceEmailDeliveries.invoiceId, invoiceIds)
                    );
            const deliveriesByInvoice = Map.groupBy(
              rows,
              ({ invoiceId }) => invoiceId
            );
            return new Map(
              invoiceIds.map((invoiceId) => {
                const summary = summarizeInvoiceDeliveries(
                  deliveriesByInvoice.get(invoiceId) ?? []
                );
                return [invoiceId, summary] as const;
              })
            );
          }
        ),
      } satisfies IInvoiceEmailDeliveryRepository;
    })
  );

  /** The repository over the Workspace database. */
  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}

/** Summarizes one invoice's delivery rows, read with their claim staleness. */
const summarizeInvoiceDeliveries = (
  deliveries: readonly {
    readonly audience: InvoiceEmailDeliveryAudience;
    readonly state: InvoiceEmailDeliveryState;
    readonly acceptedAt: Temporal.Instant | null;
    readonly stale: boolean;
  }[]
): InvoiceDeliverySummary => {
  const statusOf = (
    audience: InvoiceEmailDeliveryAudience
  ): InvoiceDeliveryStatus =>
    deliveries.find((delivery) => delivery.audience === audience)?.state ??
    "missing";
  const customer = statusOf("customer");
  const internal = statusOf("internal");
  return {
    customer,
    internal,
    needsAttention:
      deliveries.some(({ stale }) => stale) ||
      [customer, internal].some(
        (status) => status === "missing" || status === "failed"
      ),
    sentTo: invoiceEmailDeliveryAudiences.filter((audience) =>
      deliveries.some(
        (delivery) =>
          delivery.audience === audience && delivery.acceptedAt !== null
      )
    ),
  };
};

/** The delivery summary of an invoice with no delivery yet. */
export const noInvoiceDeliveries: InvoiceDeliverySummary =
  summarizeInvoiceDeliveries([]);
