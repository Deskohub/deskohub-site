import { decodeNexiWebhookNotification } from "@deskohub/nexi";
import { Effect, Option } from "effect";
import { readJsonBody } from "../../../../shared/backend/read-json-body";
import { SavedCardService } from "./saved-card.service";
import {
  savedCardServiceRefusal,
  savedCardWebhookRefusal,
} from "./saved-card-webhook-disposition";

/**
 * Settles the card enrollment a Nexi notification is about. Its security
 * token must match the one stored for the order; anyone can post here, so a
 * notification without one is refused before the service reads anything.
 *
 * A notification that can't succeed is refused for good, and one a retry may
 * settle is refused retryably. A body that fails to arrive is not a refusal:
 * the route answers it 500, so Nexi may deliver it again. That is intended
 * and matches the payment route, though the website's card route answers 400.
 * Neither the body nor the security token enters a refusal or a log line.
 */
export const settleSavedCardNotification = Effect.fn(
  "savedCardNotification.settle"
)(function* (request: Request) {
  const { securityToken, operation } = yield* readNotification(request);
  if (securityToken === undefined) {
    return yield* savedCardWebhookRefusal("missing_security_token");
  }
  const cards = yield* SavedCardService;
  const outcome = yield* cards
    .reconcileEnrollmentByOrderId(operation.orderId, securityToken)
    .pipe(Effect.mapError(savedCardServiceRefusal));
  if (outcome === "not_found") {
    return yield* savedCardWebhookRefusal("unknown_enrollment");
  }
  yield* Effect.logInfo("Saved card webhook processed", { outcome });
  return {};
});

// The decoding issue quotes the body, so the refusal leaves it out.
const parseFailed = () => savedCardWebhookRefusal("parse_failed");

const readNotification = (request: Request) =>
  readJsonBody(request).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(parseFailed()),
        onSome: (payload) =>
          decodeNexiWebhookNotification(payload).pipe(
            Effect.mapError(parseFailed)
          ),
      })
    )
  );
