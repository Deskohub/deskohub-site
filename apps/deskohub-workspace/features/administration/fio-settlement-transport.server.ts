import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  FioRefundUnavailable,
  recordFioManualRefund as recordLocalFioManualRefund,
} from "@deskohub/workspace-backend/features/administration/fio-manual-refund";
import type { FioStaffSettlement as FioStaffSettlementWire } from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import {
  FioPaymentSettlementRepository,
  type FioStaffSettlement,
} from "@/features/checkout/backend/repositories/fio-payment-settlement.repository";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { type OrderId, orderIdSchema } from "@/features/order/order";
import { updateInvalidatedTags } from "@/shared/backend/cache-invalidation";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
import { administrationFioSettlements } from "./fio-settlement-layer.server";

export { FioRefundUnavailable };

export type FioStaffQueue = "unmatched" | "refund_required";

export interface FioSettlementQueueInput {
  readonly kind: FioStaffQueue;
  readonly beforeId?: string;
}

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

/** The FIO movements recorded against one order read from a connected Workspace backend client. */
export const listFioOrderMovementsFromBackend = (
  client: WorkspaceRpcClient,
  orderId: OrderId
) =>
  client
    .listFioOrderMovements({ orderId })
    .pipe(Effect.map((rows) => rows.map(fromWire)));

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
    (client) => listFioOrderMovementsFromBackend(client, orderId)
  );

/** One page of a staff FIO queue read from a connected Workspace backend client. */
export const listFioSettlementQueueFromBackend = (
  client: WorkspaceRpcClient,
  input: FioSettlementQueueInput
) =>
  client
    .listFioSettlementQueue(input)
    .pipe(Effect.map((rows) => rows.map(fromWire)));

/** One page of a staff FIO queue, before the given settlement. */
export const listFioSettlementQueue = (
  locale: SupportedLocale,
  input: FioSettlementQueueInput
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(FioPaymentSettlementRepository, (settlements) =>
      settlements.listForStaff(input)
    ).pipe(Effect.provide(administrationFioSettlements)),
    (client) => listFioSettlementQueueFromBackend(client, input)
  );

/**
 * Records a manual FIO refund through a connected Workspace backend client. A
 * remote refusal comes back as the local error, so the action's copy reads both
 * alike, and the backend's cache tags expire here.
 */
export const recordFioManualRefundFromBackend = (
  client: WorkspaceRpcClient,
  settlementId: string
) =>
  client.recordFioManualRefund({ settlementId }).pipe(
    Effect.flatMap(updateInvalidatedTags),
    Effect.map((result) => ({
      orderId:
        result.orderId === undefined
          ? null
          : orderIdSchema.make(result.orderId),
      refundedAt: result.refundedAt,
    })),
    Effect.catchTag("FioRefundUnavailable", () =>
      Effect.fail(new FioRefundUnavailable())
    )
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
    (client) => recordFioManualRefundFromBackend(client, settlementId)
  );
