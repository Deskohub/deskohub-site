import { authenticateGoogleInvoker } from "@deskohub/google-oidc";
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
import { deliverCloudTask } from "@deskohub/workspace-backend/shared/backend/queue/cloud-tasks-delivery";
import { ConfiguredCloudTasksPublisher } from "@deskohub/workspace-backend/shared/backend/queue/configured-cloud-tasks-publisher";
import { Config, Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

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

const invokerSettings = Config.all({
  audience: Config.option(Config.String("WORKSPACE_TASKS_AUDIENCE")),
  email: Config.option(Config.String("WORKSPACE_TASKS_INVOKER_EMAIL")),
});

/**
 * The tasks worker's Fio account poll queue handler. It accepts only the
 * tasks invoker's Google-signed OIDC token, then polls the account the task
 * names.
 */
export const fioAccountPollRoute = (preview: boolean) =>
  HttpRouter.add(
    "POST",
    "/api/queues/workspace/fio-account-poll",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const config = yield* invokerSettings;
      const webRequest = yield* HttpServerRequest.toWeb(request);
      const auth = yield* authenticateGoogleInvoker(
        webRequest,
        Option.isSome(config.audience) && Option.isSome(config.email)
          ? { audience: config.audience.value, email: config.email.value }
          : undefined
      ).pipe(Effect.result);
      if (auth._tag === "Failure") {
        return HttpServerResponse.empty({ status: auth.failure.status });
      }
      // Task headers are logged only after the request is authenticated.
      const response = yield* deliverCloudTask(
        webRequest,
        fioPollTopic.topic,
        pollFioAccount,
        preview ? "preview" : "durable"
      );
      return HttpServerResponse.fromWeb(response);
    }).pipe(
      Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 500 }))
    )
  );
