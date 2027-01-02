import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { noRecoveryNeeded } from "@deskohub/workspace-backend/db/recovery-need";
import { nextPaidFulfillment } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { nextPaymentRefunds } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-refund.repository";
import { emailAutomationJob } from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-planner.service";
import { nextReservationHolds } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { nextInviteeNotices } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-notice-worker";
import { nextWithdrawals } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.repository";
import { configuredPostHogEmailConnection } from "@deskohub/workspace-backend/shared/backend/config/posthog-email.config";
import { nextPostHogDeliveries } from "@deskohub/workspace-backend/shared/backend/email/posthog-email-deliveries.repository";
import {
  ConfiguredCloudTasksPublisher,
  recoveryWakeEnabled,
} from "@deskohub/workspace-backend/shared/backend/queue/configured-cloud-tasks-publisher";
import { recoveryWake } from "@deskohub/workspace-backend/shared/backend/queue/recovery-wake";
import { AutomationPlannerWorkerLive } from "@deskohub/workspace-backend/workers/email-campaign-workers";
import { WorkerPaymentProviders } from "@deskohub/workspace-backend/workers/payment-provider";
import {
  nextLatePayments,
  nextPassWork,
} from "@deskohub/workspace-backend/workers/recovery-needs";
import {
  consumeRecoveryWake,
  type RecoveryJob,
} from "@deskohub/workspace-backend/workers/recovery-wake";
import { Effect, Layer, Option } from "effect";
import { contractWithdrawalsSweep } from "./contract-withdrawals-route";
import { latePaymentsSweep } from "./late-payments-route";
import { paidFulfillmentReconciliationSweep } from "./paid-fulfillment-routes";
import { passPurchasesSweep } from "./pass-purchases-route";
import { paymentRefundsSweep } from "./payment-refunds-route";
import { postHogEmailDeliveriesSweep } from "./posthog-email-deliveries-route";
import { reservationHoldsSweep } from "./reservation-hold-cleanup-routes";
import { reservationInviteeNoticesSweep } from "./reservation-invitee-notices-route";
import { tasksQueueRoute } from "./worker-routes";

const payments = WorkerPaymentProviders.pipe(
  Layer.provideMerge(WorkspaceDatabase.Default)
);

const recoveryJobs: readonly RecoveryJob[] = [
  emailAutomationJob(AutomationPlannerWorkerLive),
  {
    name: "reservation-invitee-notices",
    run: reservationInviteeNoticesSweep().runSweep,
    nextNeed: (now) =>
      nextInviteeNotices(now).pipe(Effect.provide(WorkspaceDatabase.Default)),
  },
  {
    name: "contract-withdrawals",
    run: contractWithdrawalsSweep().runSweep,
    nextNeed: (now) =>
      nextWithdrawals(now).pipe(Effect.provide(WorkspaceDatabase.Default)),
  },
  {
    name: "paid-fulfillment",
    run: paidFulfillmentReconciliationSweep().runSweep,
    nextNeed: (now) =>
      nextPaidFulfillment(now).pipe(Effect.provide(WorkspaceDatabase.Default)),
  },
  {
    name: "late-payments",
    run: latePaymentsSweep().runSweep,
    nextNeed: (now) => nextLatePayments(now).pipe(Effect.provide(payments)),
  },
  {
    name: "pass-purchases",
    run: passPurchasesSweep().runSweep,
    nextNeed: (now) => nextPassWork(now).pipe(Effect.provide(payments)),
  },
  {
    name: "reservation-holds",
    run: reservationHoldsSweep().runSweep,
    nextNeed: (now) =>
      nextReservationHolds(now).pipe(Effect.provide(WorkspaceDatabase.Default)),
  },
  {
    name: "payment-refunds",
    run: paymentRefundsSweep().pipe(Effect.flatMap((sweep) => sweep.runSweep)),
    nextNeed: (now) => nextPaymentRefunds(now).pipe(Effect.provide(payments)),
  },
  {
    name: "posthog-email-deliveries",
    run: postHogEmailDeliveriesSweep(undefined, "wake").runSweep,
    nextNeed: (now) =>
      Effect.flatMap(configuredPostHogEmailConnection, (connection) =>
        Option.isSome(connection)
          ? nextPostHogDeliveries(now).pipe(
              Effect.provide(WorkspaceDatabase.Default)
            )
          : Effect.succeed(noRecoveryNeeded)
      ),
  },
];

const consume = consumeRecoveryWake(recoveryJobs);
export const recoveryWakeRoute = (preview: boolean) =>
  tasksQueueRoute({
    path: "/api/queues/workspace/recovery-wake",
    topic: recoveryWake.topic,
    preview,
    consume: (delivery, mode) =>
      Effect.flatMap(recoveryWakeEnabled, (enabled) =>
        enabled
          ? consume(delivery, mode).pipe(
              Effect.provide(ConfiguredCloudTasksPublisher)
            )
          : Effect.succeed({ _tag: "Invalid" as const })
      ),
  });
