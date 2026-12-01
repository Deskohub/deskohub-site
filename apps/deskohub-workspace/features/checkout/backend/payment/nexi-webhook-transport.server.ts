import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import { Effect, Option, type Schema } from "effect";
import { revalidateTag } from "next/cache";
import { capturePaymentAnalytics } from "@deskohub/workspace-backend/features/checkout/backend/analytics/captured-payment-analytics";
import { checkoutSubmitDeadline } from "@/features/checkout/backend/checkout/checkout-submit-deadline";
import { replayQueuePublications } from "@/shared/backend/queue/replay-queue-publications";
import { checkoutBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { NexiWebhookProcessingError } from "./nexi-webhook.service";

const unavailable = (cause: unknown) =>
  new NexiWebhookProcessingError({
    errorCode: "nexi_webhook_transition_failed",
    message: "Workspace backend could not process the Nexi webhook.",
    cause,
  });

/**
 * Processes a Nexi notification on the Workspace backend when checkout runs
 * there. The queue messages
 * and analytics it recorded are published here, refused or not, and its
 * cache tags are revalidated. `None` means the backend has no handler for the
 * order's kind and wrote nothing, or that checkout runs locally, so the
 * caller processes it locally.
 */
export const processNexiWebhookOnBackend = Effect.fnUntraced(
  function* (notification: Schema.Json) {
    const { transport, preview } = yield* checkoutBackend;
    if (transport === "local") return Option.none();
    const outcome = yield* withWorkspaceRpcClient(
      RequestCaller.public(baseLocale),
      preview,
      (client) => client.processNexiWebhook({ notification }),
      "standard",
      checkoutSubmitDeadline
    ).pipe(
      Effect.map((mutation) => ({ refused: undefined, mutation })),
      Effect.catchTag("NexiWebhookRefused", (refused) =>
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
    if (failure === "unsupported_order_kind") {
      yield* Effect.logInfo(
        "Nexi webhook order kind is processed locally until it moves"
      );
      return Option.none();
    }
    return yield* new NexiWebhookProcessingError({
      errorCode: `nexi_webhook_${failure}`,
      message: "Workspace backend refused the Nexi webhook.",
      ...(eventId !== undefined && { eventId }),
      ...(orderId !== undefined && { orderId }),
    });
  },
  (effect) =>
    effect.pipe(
      Effect.mapError((cause) =>
        cause instanceof NexiWebhookProcessingError ? cause : unavailable(cause)
      )
    )
);
