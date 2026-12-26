import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  FioRefundUnavailable,
  recordFioManualRefund as recordLocalFioManualRefund,
} from "@deskohub/workspace-backend/features/administration/fio-manual-refund";
import type { FioStaffSettlement as FioStaffSettlementWire } from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { updateTag } from "next/cache";
import {
  FioPaymentSettlementRepository,
  type FioStaffSettlement,
} from "@/features/checkout/backend/repositories/fio-payment-settlement.repository";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { type OrderId, orderIdSchema } from "@/features/order/order";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import { administrationFioSettlements } from "./fio-settlement-layer.server";

export { FioRefundUnavailable };

export type FioStaffQueue = "unmatched" | "refund_required";

const fromWire = (
  settlement: typeof FioStaffSettlementWire.Type
): FioStaffSettlement => ({
  ...settlement,
  // A backend from before these fields lists only returns staff can record.
  canRecordRefund:
    settlement.canRecordRefund ?? settlement.disposition === "refund_required",
  orderKind: settlement.orderKind ?? null,
  recoveryNeededReview: settlement.recoveryNeededReview ?? false,
  orderId:
    settlement.orderId === null ? null : orderIdSchema.make(settlement.orderId),
  paymentAttemptId:
    settlement.paymentAttemptId === null
      ? null
      : paymentAttemptIdSchema.make(settlement.paymentAttemptId),
  observedAt: Temporal.Instant.from(settlement.observedAt),
  refundedAt:
    settlement.refundedAt === null
      ? null
      : Temporal.Instant.from(settlement.refundedAt),
});

/** The FIO movements recorded against one order. */
export const listFioOrderMovements = (
  locale: SupportedLocale,
  orderId: OrderId
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(FioPaymentSettlementRepository, (settlements) =>
      settlements.listForOrder(orderId)
    ).pipe(Effect.provide(administrationFioSettlements)),
    (client) =>
      client
        .listFioOrderMovements({ orderId })
        .pipe(Effect.map((rows) => rows.map(fromWire)))
  );

/** One page of a staff FIO queue, before the given settlement. */
export const listFioSettlementQueue = (
  locale: SupportedLocale,
  input: { readonly kind: FioStaffQueue; readonly beforeId?: string }
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(FioPaymentSettlementRepository, (settlements) =>
      settlements.listForStaff(input)
    ).pipe(Effect.provide(administrationFioSettlements)),
    (client) =>
      client
        .listFioSettlementQueue(input)
        .pipe(Effect.map((rows) => rows.map(fromWire)))
  );

/**
 * Records a manual FIO refund where the transport places it. A remote
 * refusal comes back as the local error, so the action's copy reads both
 * alike, and the backend's cache tags expire here.
 */
export const recordFioManualRefund = (
  locale: SupportedLocale,
  settlementId: string
) =>
  withAdministrationTransport(
    locale,
    recordLocalFioManualRefund(settlementId).pipe(
      Effect.provide(administrationFioSettlements)
    ),
    (client) =>
      client.recordFioManualRefund({ settlementId }).pipe(
        Effect.tap(({ invalidated }) =>
          Effect.sync(() => {
            for (const tag of invalidated) updateTag(tag);
          })
        ),
        Effect.map(({ result }) => ({
          orderId:
            result.orderId === undefined
              ? null
              : orderIdSchema.make(result.orderId),
          refundedAt: result.refundedAt,
        })),
        Effect.catchTag("FioRefundUnavailable", () =>
          Effect.fail(new FioRefundUnavailable())
        )
      )
  );
