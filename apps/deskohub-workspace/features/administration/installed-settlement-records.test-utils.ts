import "@/shared/polyfills/temporal";

import type { AdminPaymentsRpcHandlersOver } from "@deskohub/workspace-backend/features/administration/admin-payments-rpc-handlers";
import type { PaymentAdministrationService } from "@deskohub/workspace-backend/features/administration/payment-administration.service";
import type {
  FioPaymentSettlementRepository,
  FioStaffSettlement,
} from "@deskohub/workspace-backend/features/checkout/backend/repositories/fio-payment-settlement.repository";
import type { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import type { observingConfig } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import type {
  AdministratorSessionOptions,
  recordAdministratorAccess,
} from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  AdminPaymentsRpcs,
  Caller,
  type FioStaffSettlement as FioStaffSettlementWire,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import {
  type WorkspaceCacheTag,
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect, Layer, Logger, Option } from "effect";
import { type Rpc, type RpcGroup, RpcServer } from "effect/rpc";
import { orderIdSchema } from "@/features/order/order";
import { serveAdministrationApi } from "./installed-administration.test-utils";
import {
  installedPendingRefund,
  installedUnmatchedTransfer,
  syntheticAdministratorUser,
  syntheticSessionCookie,
} from "./installed-settlement-queue.test-utils";

export const installedOrderId = orderIdSchema.make(
  "01980000-0000-7000-8000-000000000211"
);
export const siblingOrderId = orderIdSchema.make(
  "01980000-0000-7000-8000-000000000299"
);

export const installedOrderRefundable: FioStaffSettlement = {
  ...installedPendingRefund,
  id: "01980000-0000-7000-8000-000000000111",
  orderId: installedOrderId,
  movementId: "9900001111",
  refundedAt: null,
  canRecordRefund: true,
};

export const installedUnmatchedRefundable: FioStaffSettlement = {
  ...installedUnmatchedTransfer,
  id: "01980000-0000-7000-8000-000000000112",
  movementId: "9900001112",
  canRecordRefund: true,
};

export const siblingOrderRefundable: FioStaffSettlement = {
  ...installedPendingRefund,
  id: "01980000-0000-7000-8000-000000000199",
  orderId: siblingOrderId,
  accountKey: "synthetic-sibling-account",
  movementId: "9900001999",
  refundedAt: null,
  canRecordRefund: true,
};

export const syntheticInvalidatedTag: WorkspaceCacheTag = workspaceCacheTag(
  workspaceCacheTags.reservationRecords
);

export const conflictingPaymentAmbientEnv = {
  WORKSPACE_ADMIN_TRANSPORT: "local",
  WORKSPACE_API_ORIGIN: "https://wrong-ambient.example.test",
  FIO_API_TOKEN: "synthetic-ambient-fio-token",
  NEXI_API_KEY: "synthetic-ambient-nexi-key",
} as const;

interface RecordedOrderMovementCall {
  readonly orderId: string;
  readonly locale: string | undefined;
}

interface RecordedManualRefundCall {
  readonly settlementId: string;
  readonly refundedAt: Temporal.Instant;
  readonly locale: string | undefined;
}

export interface InstalledSettlementRecordsApiOptions
  extends AdministratorSessionOptions {
  readonly listForOrder: (
    orderId: string
  ) => Effect.Effect<readonly FioStaffSettlement[], EffectDrizzleQueryError>;
  readonly markManualRefunded: (
    settlementId: string,
    refundedAt: Temporal.Instant
  ) => Effect.Effect<FioStaffSettlement | null, EffectDrizzleQueryError>;
  readonly invalidateTags?: readonly WorkspaceCacheTag[];
  readonly unavailable?: () => boolean;
}

const servePaymentsRpc = (
  expected: PreviewProofTarget,
  disposables: (() => Promise<void>)[],
  handlers: Layer.Layer<Rpc.ToHandler<RpcGroup.Rpcs<typeof AdminPaymentsRpcs>>>,
  access: ReturnType<typeof recordAdministratorAccess>,
  configLayer: Layer.Layer<never>
) =>
  serveAdministrationApi(expected, disposables, (path) =>
    RpcServer.layerHttp({
      group: AdminPaymentsRpcs,
      path,
      protocol: "http",
      disableFatalDefects: true,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          handlers,
          access.layer,
          configLayer,
          WorkspaceRpcSerialization,
          Logger.layer([])
        )
      )
    )
  );

interface SettlementBackend {
  readonly AdminPaymentsRpcHandlersOver: typeof AdminPaymentsRpcHandlersOver;
  readonly PaymentAdministrationService: typeof PaymentAdministrationService;
  readonly FioPaymentSettlementRepository: typeof FioPaymentSettlementRepository;
  readonly CacheInvalidation: typeof CacheInvalidation;
  readonly observingConfig: typeof observingConfig;
  readonly recordAdministratorAccess: typeof recordAdministratorAccess;
}

export const serveInstalledSettlementRecordsApi = (
  {
    AdminPaymentsRpcHandlersOver,
    PaymentAdministrationService,
    FioPaymentSettlementRepository,
    CacheInvalidation,
    observingConfig,
    recordAdministratorAccess,
  }: SettlementBackend,
  expected: PreviewProofTarget,
  options: InstalledSettlementRecordsApiOptions,
  disposables: (() => Promise<void>)[]
) => {
  const access = recordAdministratorAccess(options);
  const config = observingConfig(conflictingPaymentAmbientEnv);
  const orderMovementCalls: RecordedOrderMovementCall[] = [];
  const manualRefundCalls: RecordedManualRefundCall[] = [];

  const repositoryLayer = Layer.mock(FioPaymentSettlementRepository)({
    listForStaff: () => Effect.die("listForStaff unused in records test"),
    listForOrder: (orderId) =>
      Effect.gen(function* () {
        const caller = yield* Effect.serviceOption(Caller);
        orderMovementCalls.push({
          orderId,
          locale: Option.isSome(caller) ? caller.value.locale : undefined,
        });
        return yield* options.listForOrder(orderId);
      }),
    markManualRefunded: (settlementId, refundedAt) =>
      Effect.gen(function* () {
        const caller = yield* Effect.serviceOption(Caller);
        manualRefundCalls.push({
          settlementId,
          refundedAt,
          locale: Option.isSome(caller) ? caller.value.locale : undefined,
        });
        const updated = yield* options.markManualRefunded(
          settlementId,
          refundedAt
        );
        if (updated && options.invalidateTags?.length) {
          const cache = yield* Effect.serviceOption(CacheInvalidation);
          if (Option.isSome(cache)) {
            yield* cache.value.invalidate(options.invalidateTags);
          }
        }
        return updated;
      }),
  });

  // PaymentAdministrationService is intentionally unimplemented so any attempt
  // to touch Nexi or another payment provider fails immediately.
  const handlers = AdminPaymentsRpcHandlersOver.pipe(
    Layer.provide(
      Layer.merge(repositoryLayer, Layer.mock(PaymentAdministrationService)({}))
    )
  );
  const baseAnswer = servePaymentsRpc(
    expected,
    disposables,
    handlers,
    access,
    config.layer
  );

  return {
    forwardedCookies: access.forwardedCookies,
    grantLookups: access.grantLookups,
    actionLog: access.actionLog,
    observedConfigKeys: config.observedConfigKeys,
    orderMovementCalls,
    manualRefundCalls,
    answer: async (request: Request) =>
      options.unavailable?.()
        ? new Response("service unavailable", { status: 503 })
        : baseAnswer(request),
  };
};

export const serveLegacyFioOrderMovementsApi = (
  recordAdministratorAccess: SettlementBackend["recordAdministratorAccess"],
  expected: PreviewProofTarget,
  wireRows: readonly (typeof FioStaffSettlementWire.Type)[],
  disposables: (() => Promise<void>)[]
) => {
  const legacyHandlers = AdminPaymentsRpcs.toLayer(
    AdminPaymentsRpcs.of({
      "AdminPayments.listOrders": () => Effect.die("unused"),
      "AdminPayments.loadOrder": () => Effect.die("unused"),
      "AdminPayments.listOperations": () => Effect.die("unused"),
      "AdminPayments.loadOperation": () => Effect.die("unused"),
      "AdminPayments.listFioOrderMovements": () => Effect.succeed(wireRows),
      "AdminPayments.listFioSettlementQueue": () => Effect.die("unused"),
      "AdminPayments.recordFioManualRefund": () => Effect.die("unused"),
    })
  );

  const access = recordAdministratorAccess({
    getSession: async (headers) =>
      headers.get("cookie") === syntheticSessionCookie
        ? { user: syntheticAdministratorUser }
        : null,
  });
  return {
    answer: servePaymentsRpc(
      expected,
      disposables,
      legacyHandlers,
      access,
      Layer.empty
    ),
  };
};
