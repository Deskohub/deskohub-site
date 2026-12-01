import { NexiOperationIdSchema, NexiOrderIdSchema } from "@deskohub/nexi";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  AdminPaymentsRpcs,
  AdminPaymentsUnavailable,
  FioRefundUnavailable,
} from "@deskohub/workspace-rpc";
import { Config, Effect, Layer, Option, Schema } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { RequireAdministratorLive } from "../account/auth/rpc-session";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { getNexiRequestTimeoutMilliseconds } from "../checkout/backend/payment/nexi-request-timeout";
import {
  FioPaymentSettlementRepository,
  type FioStaffSettlement,
} from "../checkout/backend/repositories/fio-payment-settlement.repository";
import { checkoutNexiService } from "../checkout/reopen-payment-page-rpc";
import { recordFioManualRefund } from "./fio-manual-refund";
import { PaymentAdministrationService } from "./payment-administration.service";

const decodeOrderId = Schema.decodeUnknownOption(orderIdSchema);
const decodeNexiOrderId = Schema.decodeUnknownEffect(NexiOrderIdSchema);
const decodeNexiOperationId = Schema.decodeUnknownEffect(NexiOperationIdSchema);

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
    "AdminPayments.listOrders": (input) =>
      Effect.flatMap(PaymentAdministrationService, (payments) =>
        payments.listOrders(input)
      ).pipe(orUnavailable),
    "AdminPayments.loadOrder": ({ orderId }) =>
      Effect.flatMap(decodeNexiOrderId(orderId), (id) =>
        Effect.flatMap(PaymentAdministrationService, (payments) =>
          payments.loadOrder(id)
        )
      ).pipe(orUnavailable),
    "AdminPayments.listOperations": (input) =>
      Effect.flatMap(PaymentAdministrationService, (payments) =>
        payments.listOperations(input)
      ).pipe(orUnavailable),
    "AdminPayments.loadOperation": ({ operationId }) =>
      Effect.flatMap(decodeNexiOperationId(operationId), (id) =>
        Effect.flatMap(PaymentAdministrationService, (payments) =>
          payments.loadOperation(id)
        )
      ).pipe(orUnavailable),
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

/** Nexi with this deployment's request timeout. */
const deploymentNexi = Layer.unwrap(
  Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
    Config.withDefault(""),
    Effect.map((stage) =>
      checkoutNexiService(getNexiRequestTimeoutMilliseconds(stage))
    )
  )
);

/**
 * Payment administration that reads Nexi's settings on each call, as
 * checkout does, so a host without them still starts and only these reads
 * fail.
 */
export const paymentAdministrationPerCall = Layer.effect(
  PaymentAdministrationService,
  Effect.gen(function* () {
    const database = yield* Effect.context<WorkspaceDatabase>();
    const service = Effect.gen(function* () {
      return yield* PaymentAdministrationService;
    }).pipe(
      Effect.provide(
        PaymentAdministrationService.Default.pipe(Layer.provide(deploymentNexi))
      ),
      Effect.provideContext(database),
      Effect.orDie
    );
    return PaymentAdministrationService.of({
      listOrders: (input) =>
        Effect.flatMap(service, (payments) => payments.listOrders(input)),
      loadOrder: (orderId) =>
        Effect.flatMap(service, (payments) => payments.loadOrder(orderId)),
      listOperations: (input) =>
        Effect.flatMap(service, (payments) => payments.listOperations(input)),
      loadOperation: (operationId) =>
        Effect.flatMap(service, (payments) =>
          payments.loadOperation(operationId)
        ),
      loadReservationOrders: (reservationId) =>
        Effect.flatMap(service, (payments) =>
          payments.loadReservationOrders(reservationId)
        ),
    });
  })
);

/**
 * The payment administration handlers and the administrator gate they run
 * behind, which reads the grant from the database on every call.
 */
export const AdminPaymentsRpcHandlers = Layer.mergeAll(
  AdminPaymentsRpcHandlersOver.pipe(
    Layer.provide(
      Layer.merge(
        FioPaymentSettlementRepository.Default,
        paymentAdministrationPerCall
      )
    )
  ),
  RequireAdministratorLive.pipe(Layer.provide(AccountRoleGrants.Default))
);
