import "server-only";

import { Effect, type Layer } from "effect";
import { defineWebhookRoute } from "@/shared/backend/service-route";
import { isParsedJson } from "@/shared/utils/parsed-json";
import {
  decodeNexiWebhookNotification,
  SavedCardService,
} from "./backend/saved-card.service";
import {
  savedCardServiceRefusal,
  savedCardWebhookRefusal,
} from "./backend/saved-card-webhook-disposition";
import {
  hasInstalledPreviewWithoutSavedCards,
  installedPreviewSavedCardUnavailableResponse,
} from "./preview-saved-cards.server";

// Neither the body nor the decoding issue enters the refusal, as neither
// enters the logs.
const parseFailed = () => savedCardWebhookRefusal("parse_failed");

const readNotification = (request: Request) =>
  Effect.tryPromise({ try: () => request.json(), catch: parseFailed }).pipe(
    Effect.filterOrFail(isParsedJson, parseFailed),
    Effect.flatMap((payload) =>
      decodeNexiWebhookNotification(payload).pipe(Effect.mapError(parseFailed))
    )
  );

const settleNotifiedEnrollment = Effect.fn("savedCardWebhook.settle")(
  function* (request: Request) {
    const { securityToken, operation } = yield* readNotification(request);
    if (securityToken === undefined) {
      return yield* savedCardWebhookRefusal("missing_security_token");
    }
    const outcome = yield* Effect.flatMap(SavedCardService, (cards) =>
      cards.reconcileEnrollmentByOrderId(operation.orderId, securityToken)
    ).pipe(Effect.mapError(savedCardServiceRefusal));
    if (outcome === "not_found") {
      return yield* savedCardWebhookRefusal("unknown_enrollment");
    }
    yield* Effect.logInfo("Saved card webhook processed", { outcome });
    return {};
  }
);

/**
 * `POST /api/webhooks/nexi/cards`: Nexi's notifications about saved-card
 * enrollments. Settles the enrollment the notification's security token
 * matches. A service that can't be built, or a defect, answers 500, so Nexi
 * delivers the notification again.
 */
export const makeSavedCardWebhookPost = (
  savedCards?: Layer.Layer<SavedCardService, unknown>
) => {
  const handle = defineWebhookRoute(
    {
      operation: "account.saved-card.webhook",
      failureMessage: "Saved card webhook processing failed",
    },
    (request) =>
      Effect.suspend(() =>
        settleNotifiedEnrollment(request).pipe(
          Effect.provide(savedCards ?? SavedCardService.Live)
        )
      )
  );
  return (request: Request) =>
    hasInstalledPreviewWithoutSavedCards()
      ? Promise.resolve(installedPreviewSavedCardUnavailableResponse())
      : handle(request);
};
