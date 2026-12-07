import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import { Effect, Option, type Schema } from "effect";
import { revalidateTag } from "next/cache";
import { capturePaymentAnalytics } from "@/features/checkout/backend/analytics/captured-payment-analytics.server";
import { checkoutSubmitDeadline } from "@/features/checkout/backend/checkout/checkout-submit-deadline";
import { replayQueuePublications } from "@/shared/backend/queue/replay-queue-publications";
import { checkoutBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { MockPaymentWebhookError } from "./mock-payment-webhook.service";

const unavailable = (cause: unknown) =>
  new MockPaymentWebhookError({
    errorCode: "mock_webhook_transition_failed",
    failure: "transition_failed",
    message: "Workspace backend could not process the mock payment webhook.",
    cause,
  });

/** Publishes the backend's queue and analytics effects for RPC checkout. */
export const processMockPaymentWebhookOnBackend = Effect.fnUntraced(
  function* (notification: Schema.Json) {
    const { transport, preview } = yield* checkoutBackend;
    if (transport === "local") return Option.none();
    const outcome = yield* withWorkspaceRpcClient(
      RequestCaller.public(baseLocale),
      preview,
      (client) => client.processMockPaymentWebhook({ notification }),
      "standard",
      checkoutSubmitDeadline
    ).pipe(
      Effect.map((mutation) => ({ refused: undefined, mutation })),
      Effect.catchTag("MockPaymentWebhookRefused", (refused) =>
        Effect.succeed({ refused, mutation: undefined })
      ),
      Effect.mapError(unavailable)
    );
    const recorded = outcome.refused ?? outcome.mutation.result;
    yield* replayQueuePublications(recorded.publications).pipe(
      Effect.mapError(unavailable)
    );
    yield* capturePaymentAnalytics(recorded.analytics);
    if (outcome.mutation) {
      for (const tag of outcome.mutation.invalidated) {
        revalidateTag(tag, { expire: 0 });
      }
      return Option.some(outcome.mutation.result.result);
    }
    const { failure, eventId, orderId } = outcome.refused;
    return yield* new MockPaymentWebhookError({
      errorCode: `mock_webhook_${failure}`,
      failure,
      message: "Workspace backend refused the mock payment webhook.",
      ...(eventId !== undefined && { eventId }),
      ...(orderId !== undefined && { orderId }),
    });
  },
  (effect) =>
    effect.pipe(
      Effect.mapError((cause) =>
        cause instanceof MockPaymentWebhookError ? cause : unavailable(cause)
      )
    )
);
