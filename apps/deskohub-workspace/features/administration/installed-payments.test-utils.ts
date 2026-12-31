import "@/shared/polyfills/temporal";
import type { NexiOperationIdSchema, NexiOrderIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import type { AdminPaymentsRpcHandlersOver } from "@deskohub/workspace-backend/features/administration/admin-payments-rpc-handlers";
import type { PaymentAdministrationService } from "@deskohub/workspace-backend/features/administration/payment-administration.service";
import type { FioPaymentSettlementRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/fio-payment-settlement.repository";
import type {
  AdministratorSessionOptions,
  recordAdministratorAccess,
} from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  AdminPaymentsRpcs,
  AdminPaymentsUnavailable,
  Caller,
  CallerContext,
  RequireAdministrator,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Logger, Option, Schema } from "effect";
import { Rpc, RpcGroup, RpcServer } from "effect/rpc";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { pageOutcome as readPage } from "@/shared/testing/page-outcome.test-utils";
import { serveAdministrationApi } from "./installed-administration.test-utils";
import type { AdministrationOrder } from "./payment-administration.service";

const sessionCookie =
  "__Secure-better-auth.session_token=synthetic-installed-payments-session";
const otherSessionCookie =
  "__Secure-better-auth.session_token=synthetic-installed-payments-other";
const noisyCookies = `${sessionCookie}; NEXT_LOCALE=en-US; untrusted=drop-me`;

export interface PaymentsApiOptions
  extends Partial<AdministratorSessionOptions> {
  readonly orderAmount?: number;
  readonly unavailable?: () => boolean;
}

interface RecordedPaymentCall {
  readonly operation: string;
  readonly input: string | object;
  readonly locale: string | undefined;
}

interface PaymentBackend {
  readonly AdminPaymentsRpcHandlersOver: typeof AdminPaymentsRpcHandlersOver;
  readonly PaymentAdministrationService: typeof PaymentAdministrationService;
  readonly FioPaymentSettlementRepository: typeof FioPaymentSettlementRepository;
  readonly recordAdministratorAccess: typeof recordAdministratorAccess;
  readonly NexiOperationIdSchema: typeof NexiOperationIdSchema;
  readonly NexiOrderIdSchema: typeof NexiOrderIdSchema;
}

export const installedPayments = ({
  NexiOperationIdSchema,
  NexiOrderIdSchema,
  AdminPaymentsRpcHandlersOver,
  PaymentAdministrationService,
  FioPaymentSettlementRepository,
  recordAdministratorAccess,
}: PaymentBackend) => {
  const operator = {
    id: customerAccountIdSchema.make("synthetic-installed-payments-operator"),
    email: testEmailAddress("installed-payments-operator"),
    emailVerified: true,
    name: "Synthetic Payments Operator",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    deletionRequestedAt: null,
  };

  const orderId = NexiOrderIdSchema.make("preview-nexi-order-1");
  const operationId = NexiOperationIdSchema.make("preview-nexi-op-1");
  const reservationId = workspaceReservationIdSchema.make(
    "01980000-0000-7000-8000-000000000301"
  );

  const localOnlyOrder = (
    id: typeof orderId,
    amountValue: number
  ): AdministrationOrder => ({
    orderId: id,
    provider: null,
    providerAvailable: false,
    providerStatus: "unavailable",
    link: {
      paymentAttemptId: paymentAttemptIdSchema.make(`attempt-${id}`),
      reservationId,
      state: "paid",
      refundState: "not_required",
      stateLabel: "Paid",
      failureCode: null,
      amount: { value: amountValue, exponent: 2, currency: "CZK" },
      refundTarget: null,
      refundedAmount: null,
      refundedAt: null,
      attemptCreatedAt: "2026-08-10T09:00:00Z",
      providerOrderCreatedAt: "2026-08-10T09:00:05Z",
      providerOrderCreatedAtEstimated: false,
      updatedAt: "2026-08-10T09:05:00Z",
    },
    passLink: null,
  });

  const localOnlyOperationDetail = (id: typeof operationId) => ({
    operationId: id,
    operation: null,
    providerAvailable: false,
    providerStatus: "unavailable" as const,
    linkedReservationId: null,
    linkedPassId: null,
  });

  const signedInOperator: AdministratorSessionOptions["getSession"] = async (
    headers
  ) => (headers.get("cookie") === sessionCookie ? { user: operator } : null);

  const outcomeOf = async <A>(load: () => Promise<A>) => {
    try {
      return await readPage(load);
    } catch (error) {
      return { kind: "error" as const, error };
    }
  };

  const servePaymentsApi = (
    target: PreviewProofTarget,
    disposables: (() => Promise<void>)[],
    { orderAmount = 75_000, unavailable, ...session }: PaymentsApiOptions = {}
  ) => {
    const access = recordAdministratorAccess({
      getSession: signedInOperator,
      ...session,
    });
    const calls: RecordedPaymentCall[] = [];
    const record = (operation: string, input: string | object) =>
      Effect.flatMap(Effect.serviceOption(Caller), (caller) =>
        Effect.sync(() => {
          calls.push({
            operation,
            input,
            locale: Option.getOrUndefined(caller)?.locale,
          });
        })
      );
    const failIfUnavailable = () =>
      unavailable?.()
        ? Effect.die(new Error("synthetic payments ledger unavailable"))
        : Effect.void;

    const payments = Layer.mock(PaymentAdministrationService)({
      listOrders: (input) =>
        record("listOrders", input).pipe(
          Effect.andThen(failIfUnavailable),
          Effect.as({
            items: [localOnlyOrder(orderId, orderAmount)],
            providerAvailable: false,
            truncated: false,
          })
        ),
      loadOrder: (id) =>
        record("loadOrder", id).pipe(
          Effect.andThen(failIfUnavailable),
          Effect.as(localOnlyOrder(id, orderAmount))
        ),
      listOperations: (input) =>
        record("listOperations", input).pipe(
          Effect.andThen(failIfUnavailable),
          Effect.as({
            items: [],
            providerAvailable: false,
            truncated: false,
          })
        ),
      loadOperation: (id) =>
        record("loadOperation", id).pipe(
          Effect.andThen(failIfUnavailable),
          Effect.as(localOnlyOperationDetail(id))
        ),
    });

    const fio = Layer.mock(FioPaymentSettlementRepository)({
      listForStaff: () => Effect.die("unexpected FIO queue read"),
      listForOrder: () => Effect.die("unexpected FIO order movements read"),
      markManualRefunded: () => Effect.die("unexpected FIO refund"),
    });

    return {
      calls,
      grantLookups: access.grantLookups,
      forwardedCookies: access.forwardedCookies,
      actionLog: access.actionLog,
      answer: serveAdministrationApi(target, disposables, (path) =>
        RpcServer.layerHttp({
          group: AdminPaymentsRpcs,
          path,
          protocol: "http",
          disableFatalDefects: true,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              AdminPaymentsRpcHandlersOver.pipe(
                Layer.provide(Layer.merge(fio, payments))
              ),
              access.layer,
              WorkspaceRpcSerialization,
              Logger.layer([])
            )
          )
        )
      ),
    };
  };

  const malformedRpcs = RpcGroup.make(
    Rpc.make("AdminPayments.listOrders", {
      payload: Schema.Struct({ maxRecords: Schema.optionalKey(Schema.Number) }),
      success: Schema.Struct({ broken: Schema.String }),
      error: AdminPaymentsUnavailable,
    }),
    Rpc.make("AdminPayments.loadOperation", {
      payload: Schema.Struct({ operationId: Schema.String }),
      success: Schema.Struct({ broken: Schema.String }),
      error: AdminPaymentsUnavailable,
    })
  )
    .middleware(RequireAdministrator)
    .middleware(CallerContext);

  const serveMalformedPaymentsApi = (
    target: PreviewProofTarget,
    disposables: (() => Promise<void>)[]
  ) => {
    const access = recordAdministratorAccess({ getSession: signedInOperator });
    return {
      answer: serveAdministrationApi(target, disposables, (path) =>
        RpcServer.layerHttp({
          group: malformedRpcs,
          path,
          protocol: "http",
          disableFatalDefects: true,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              malformedRpcs.toLayer({
                "AdminPayments.listOrders": () =>
                  Effect.succeed({ broken: "orders" }),
                "AdminPayments.loadOperation": () =>
                  Effect.succeed({ broken: "operation" }),
              }),
              access.layer,
              WorkspaceRpcSerialization,
              Logger.layer([])
            )
          )
        )
      ),
    };
  };

  return {
    localOnlyOperationDetail,
    localOnlyOrder,
    noisyCookies,
    operationId,
    operator,
    orderId,
    otherSessionCookie,
    outcomeOf,
    serveMalformedPaymentsApi,
    servePaymentsApi,
    sessionCookie,
  };
};
