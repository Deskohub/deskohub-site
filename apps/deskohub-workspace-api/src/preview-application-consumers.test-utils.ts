import {
  FulfillmentLedger,
  type PaidFulfillmentProgress,
} from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import {
  ReservationFulfillment,
  WorkspacePaidFulfillmentError,
} from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/reservation-fulfillment.service";
import { ReservationHoldCleanupService } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup.service";
import { HoldCancellationInProgress } from "@deskohub/workspace-backend/features/checkout/backend/holds/unpaid-hold-release.service";
import { LatePaymentRecoveryService } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-recovery.service";
import { AutomationUnitProcessor } from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-unit-processor.service";
import { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import { consumePaidFulfillmentMessage } from "@deskohub/workspace-backend/workers/paid-fulfillment-triggers";
import {
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer, Option } from "effect";
import type { PreviewApplicationConsumerDependencies } from "./preview-application-consumers";

const reservationsTag = workspaceCacheTag(workspaceCacheTags.reservations);

const settledProgress: PaidFulfillmentProgress = {
  paymentState: "paid",
  reservationState: "confirmed",
  fulfillmentState: "fulfilled",
  latePaymentRecoveryState: null,
  withdrawn: false,
};

interface SyntheticState {
  readonly units: string[];
  readonly unitSawCache: boolean[];
  readonly paidRuns: string[];
  readonly paidLookups: string[];
  readonly recoveries: string[];
  readonly holdCleanups: string[];
  readonly holdLayerBuilds: number[];
}

export const makeSyntheticDependencies = (
  options: {
    readonly unitFail?: boolean;
    readonly paidRunFail?: boolean;
    readonly paidProgress?: PaidFulfillmentProgress;
    readonly recoveryFail?: boolean;
    readonly holdOutcome?: "cancelled" | "in-progress" | "fail" | "die-layer";

    readonly invalidateOnWrite?: boolean;
  } = {}
) => {
  const state: SyntheticState = {
    units: [],
    unitSawCache: [],
    paidRuns: [],
    paidLookups: [],
    recoveries: [],
    holdCleanups: [],
    holdLayerBuilds: [],
  };

  const maybeInvalidate = () =>
    options.invalidateOnWrite
      ? Effect.flatMap(Effect.serviceOption(CacheInvalidation), (cache) =>
          Option.isSome(cache)
            ? cache.value.invalidate([reservationsTag])
            : Effect.void
        )
      : Effect.void;

  const emailAutomationUnit = Layer.mock(AutomationUnitProcessor)({
    process: (id) =>
      Effect.flatMap(Effect.serviceOption(CacheInvalidation), (cache) => {
        state.units.push(id);
        state.unitSawCache.push(Option.isSome(cache));
        return options.unitFail
          ? Effect.die("synthetic unit failure")
          : Effect.succeed("done");
      }),
  });

  const paidTriggers = Layer.mergeAll(
    Layer.mock(ReservationFulfillment)({
      run: (id) =>
        Effect.gen(function* () {
          state.paidRuns.push(id);
          yield* maybeInvalidate();
          if (options.paidRunFail) {
            return yield* new WorkspacePaidFulfillmentError({
              orderId: id,
              failureCode: "dotypos_reservation_failed",
              message: "synthetic fulfillment failure",
            });
          }
        }),
    }),
    Layer.mock(FulfillmentLedger)({
      findPaidFulfillmentProgress: (id) =>
        Effect.sync(() => {
          state.paidLookups.push(id);
          return options.paidProgress ?? settledProgress;
        }),
    })
  );

  const paidFulfillment = consumePaidFulfillmentMessage(paidTriggers);

  const latePaymentRecovery = Layer.succeed(LatePaymentRecoveryService, {
    recover: ({ paymentAttemptId }) =>
      Effect.gen(function* () {
        state.recoveries.push(paymentAttemptId);
        yield* maybeInvalidate();
        if (options.recoveryFail) {
          return yield* Effect.die("synthetic recovery failure");
        }
        return "recovered" as const;
      }),
  });

  const reservationHoldCleanup =
    options.holdOutcome === "die-layer"
      ? Layer.effect(
          ReservationHoldCleanupService,
          Effect.suspend(() => {
            state.holdLayerBuilds.push(1);
            return Effect.die("cleanup layer must not be built");
          })
        )
      : Layer.effect(
          ReservationHoldCleanupService,
          Effect.sync(() => {
            state.holdLayerBuilds.push(1);
            return {
              sweepExpiredHolds: () => Effect.die("unexpected cron sweep"),
              cancelOrderHold: (input) =>
                Effect.gen(function* () {
                  state.holdCleanups.push(input.orderId);
                  yield* maybeInvalidate();
                  if (options.holdOutcome === "fail") {
                    return yield* Effect.die("synthetic hold cleanup failure");
                  }
                  if (options.holdOutcome === "in-progress") {
                    return new HoldCancellationInProgress({
                      staleAt: Temporal.Now.instant().add({ minutes: 5 }),
                    });
                  }
                  return "cancelled" as const;
                }),
            };
          })
        );

  const dependencies: PreviewApplicationConsumerDependencies = {
    emailAutomationUnit,
    paidFulfillment,
    latePaymentRecovery,
    reservationHoldCleanup,
  };
  return { dependencies, state };
};
