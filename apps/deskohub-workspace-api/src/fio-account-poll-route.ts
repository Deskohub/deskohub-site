import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { FioAccountPollRepository } from "@deskohub/workspace-backend/features/checkout/backend/fio/fio-account-poll.repository";
import {
  FioAccountPoller,
  fioPollRedelivery,
} from "@deskohub/workspace-backend/features/checkout/backend/fio/fio-account-poller.service";
import { FioAccounts } from "@deskohub/workspace-backend/features/checkout/backend/fio/fio-accounts.service";
import { FioMovements } from "@deskohub/workspace-backend/features/checkout/backend/fio/fio-movements.service";
import { fioPollTopic } from "@deskohub/workspace-backend/features/checkout/backend/fio/fio-poll-queue";
import { PaidFulfillmentQueueService } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import { FioPaymentSettlementService } from "@deskohub/workspace-backend/features/checkout/backend/payment/fio-payment-settlement.service";
import { LatePaymentRecoveryQueueService } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-recovery-queue.service";
import { FioPaymentSettlementRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/fio-payment-settlement.repository";
import { livePaymentLifecycleRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/qr-payment.repository";
import { ConfiguredCloudTasksPublisher } from "@deskohub/workspace-backend/shared/backend/queue/configured-cloud-tasks-publisher";
import { Effect, Layer } from "effect";
import { tasksQueueRoute } from "./worker-routes";

const QrPaymentsLive = QrPaymentRepository.Default.pipe(
  Layer.provide(WorkspaceDatabase.Default)
);
const SettlementsLive = FioPaymentSettlementService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      FioAccounts.Default,
      WorkspaceDatabase.Default,
      QrPaymentsLive,
      FioPaymentSettlementRepository.Default.pipe(
        Layer.provide(WorkspaceDatabase.Default)
      ),
      livePaymentLifecycleRepository,
      PaidFulfillmentQueueService.Default.pipe(
        Layer.provide(ConfiguredCloudTasksPublisher)
      ),
      LatePaymentRecoveryQueueService.Default.pipe(
        Layer.provide(ConfiguredCloudTasksPublisher)
      )
    )
  )
);
const PollerLive = FioAccountPoller.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspaceDatabase.Default,
      QrPaymentsLive,
      SettlementsLive,
      FioAccountPollRepository.Default,
      FioAccounts.Default,
      FioMovements.Live,
      ConfiguredCloudTasksPublisher
    )
  )
);

const pollFioAccount = fioPollTopic.consume(
  (job) =>
    Effect.flatMap(FioAccountPoller, (poller) => poller.consume(job)).pipe(
      Effect.provide(PollerLive)
    ),
  fioPollRedelivery
);

/**
 * The tasks worker's Fio account poll queue handler. It accepts only the
 * tasks invoker's Google-signed OIDC token, then polls the account the task
 * names.
 */
export const fioAccountPollRoute = (preview: boolean) =>
  tasksQueueRoute({
    path: "/api/queues/workspace/fio-account-poll",
    topic: fioPollTopic.topic,
    consume: pollFioAccount,
    preview,
  });
