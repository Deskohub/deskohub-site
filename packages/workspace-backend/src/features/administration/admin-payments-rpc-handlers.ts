import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  AdminPaymentsRpcs,
  AdminPaymentsUnavailable,
  FioRefundUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { RequireAdministratorLive } from "../account/auth/rpc-session";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import {
  FioPaymentSettlementRepository,
  type FioStaffSettlement,
} from "../checkout/backend/repositories/fio-payment-settlement.repository";
import { recordFioManualRefund } from "./fio-manual-refund";

const decodeOrderId = Schema.decodeUnknownOption(orderIdSchema);

/** Storage failures and defects read as the ledger being unavailable. */
const orUnavailable = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError(() => new AdminPaymentsUnavailable()),
    Effect.catchDefect(() => Effect.fail(new AdminPaymentsUnavailable()))
  );

const toWire = (settlement: FioStaffSettlement) => ({
  ...settlement,
  observedAt: settlement.observedAt.toString(),
  refundedAt: settlement.refundedAt?.toString() ?? null,
});

/** The payment administration handlers over whichever ledger the caller provides. */
export const AdminPaymentsRpcHandlersOver = AdminPaymentsRpcs.toLayer(
  AdminPaymentsRpcs.of({
    "AdminPayments.listFioOrderMovements": ({ orderId }) =>
      Option.match(decodeOrderId(orderId), {
        onNone: () => Effect.succeed([]),
        onSome: (id) =>
          Effect.flatMap(FioPaymentSettlementRepository, (settlements) =>
            settlements.listForOrder(id)
          ).pipe(
            Effect.map((rows) => rows.map(toWire)),
            orUnavailable
          ),
      }),
    "AdminPayments.listFioSettlementQueue": ({ kind, beforeId }) =>
      Effect.flatMap(FioPaymentSettlementRepository, (settlements) =>
        settlements.listForStaff({ kind, ...(beforeId && { beforeId }) })
      ).pipe(
        Effect.map((rows) => rows.map(toWire)),
        orUnavailable
      ),
    "AdminPayments.recordFioManualRefund": ({ settlementId }) =>
      collectCacheInvalidation(recordFioManualRefund(settlementId)).pipe(
        Effect.catchTag("FioRefundUnavailable", () =>
          Effect.fail(new FioRefundUnavailable())
        ),
        Effect.mapError((error) =>
          error instanceof FioRefundUnavailable
            ? error
            : new AdminPaymentsUnavailable()
        ),
        Effect.catchDefect(() => Effect.fail(new AdminPaymentsUnavailable()))
      ),
  })
);

/**
 * The payment administration handlers and the administrator gate they run
 * behind, which reads the grant from the database on every call.
 */
export const AdminPaymentsRpcHandlers = Layer.mergeAll(
  AdminPaymentsRpcHandlersOver.pipe(
    Layer.provide(FioPaymentSettlementRepository.Default)
  ),
  RequireAdministratorLive.pipe(Layer.provide(AccountRoleGrants.Default))
);
