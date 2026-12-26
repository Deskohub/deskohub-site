import { getReservationInvoiceBuyer } from "@deskohub/workspace-domain/features/accounting/reservation-invoice-buyer";
import {
  type PaymentAttemptId,
  paymentAttemptIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer } from "effect";
import { AccountingDocumentSnapshots } from "../accounting-document-snapshots";
import {
  InvoiceRepository,
  type ReservationInvoice,
} from "../invoice.repository";
import type { AccountingRecordUnavailable } from "../sealed-accounting-json";

/**
 * What restoring a reservation owes for its latest invoice. `reissue`: the
 * invoice was cancelled with the reservation, and its replacement issues as
 * the cancelled one did: `payment` through paid fulfillment's issuance from
 * the buyer frozen at payment, `post_order` to the cancelled invoice's own
 * buyer as the post-order page issues one the customer requested after the
 * order. `unreadable`: the cancelled invoice or its payment snapshot could
 * not be opened, so no replacement issues. `not_owed`: no invoice, a live
 * one, or one an administrator cancelled on its own.
 */
export type RestoredInvoicePlan =
  | { readonly kind: "not_owed" }
  | { readonly kind: "unreadable" }
  | RestoredInvoiceReissue;

export type RestoredInvoiceReissue = {
  readonly kind: "reissue";
  readonly origin: "payment" | "post_order";
  readonly cancelled: ReservationInvoice;
};

/** An unopenable accounting record makes the plan `unreadable`. */
const unreadable = (cause: AccountingRecordUnavailable) =>
  Effect.logWarning(
    "A restored reservation's cancelled invoice could not be opened, so no replacement is issued.",
    cause
  ).pipe(Effect.as("unreadable" as const));

/** Reads what restoring a reservation owes for its latest invoice. */
export const makeRestoredInvoicePlanner = ({
  accountingSnapshots,
  invoices,
}: {
  readonly accountingSnapshots: AccountingDocumentSnapshots["Service"];
  readonly invoices: InvoiceRepository["Service"];
}) =>
  Effect.fn("ReservationInvoiceService.planRestoredInvoice")(function* ({
    reservationId,
  }: {
    readonly reservationId: WorkspaceReservationId;
  }): Effect.fn.Return<RestoredInvoicePlan, EffectDrizzleQueryError> {
    const cancelled = yield* invoices
      .findLatestByReservationId(reservationId)
      .pipe(Effect.catchTag("AccountingRecordUnavailable", unreadable));
    if (cancelled === "unreadable") return { kind: "unreadable" };
    if (cancelled?.cancellation?.cause !== "reservation_cancellation") {
      return { kind: "not_owed" };
    }
    const source = yield* accountingSnapshots
      .find(paymentAttemptIdSchema.make(cancelled.paymentAttemptId))
      .pipe(Effect.catchTag("AccountingRecordUnavailable", unreadable));
    if (source === "unreadable") return { kind: "unreadable" };
    // The same buyer paid fulfillment issues to; without one, the
    // customer requested the cancelled invoice after the order.
    const frozenBuyer =
      source?.billing &&
      getReservationInvoiceBuyer({
        billing: source.billing,
        customerName: source.buyer.legalName,
      });
    return {
      kind: "reissue",
      origin: frozenBuyer ? "payment" : "post_order",
      cancelled,
    };
  });

/**
 * Whether the payment attempt froze a buyer to invoice, so its finished
 * booking is owed an invoice. An unopenable record answers false: none issues.
 */
const makeInvoiceRequestReader = (
  accountingSnapshots: AccountingDocumentSnapshots["Service"]
) =>
  Effect.fn("RestoredInvoicePlans.isRequestedAtPayment")(function* (
    paymentAttemptId: PaymentAttemptId
  ) {
    const source = yield* accountingSnapshots
      .find(paymentAttemptId)
      .pipe(Effect.catchTag("AccountingRecordUnavailable", unreadable));
    return (
      source !== "unreadable" &&
      Boolean(
        source?.billing &&
          getReservationInvoiceBuyer({
            billing: source.billing,
            customerName: source.buyer.legalName,
          })
      )
    );
  });

/**
 * What restoring a reservation owes for its latest invoice, over the
 * accounting records alone, for readers that issue nothing.
 */
export class RestoredInvoicePlans extends Context.Service<
  RestoredInvoicePlans,
  {
    readonly plan: ReturnType<typeof makeRestoredInvoicePlanner>;
    readonly isRequestedAtPayment: ReturnType<typeof makeInvoiceRequestReader>;
  }
>()("@deskohub-workspace/accounting/RestoredInvoicePlans") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const accountingSnapshots = yield* AccountingDocumentSnapshots;
      return {
        plan: makeRestoredInvoicePlanner({
          accountingSnapshots,
          invoices: yield* InvoiceRepository,
        }),
        isRequestedAtPayment: makeInvoiceRequestReader(accountingSnapshots),
      };
    })
  );
}
