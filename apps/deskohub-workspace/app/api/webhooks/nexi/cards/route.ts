import { decodeNexiWebhookNotification } from "@deskohub/nexi";
import { Effect } from "effect";
import {
  SavedCardError,
  SavedCardService,
} from "@/features/account/backend/saved-card.service";
import type { CustomerAccountAccessError } from "@/features/account/customer-account";
import {
  defineWebhookRoute,
  type WebhookDisposition,
  WebhookRefusal,
} from "@/shared/backend/service-route";
import { isParsedJson } from "@/shared/utils/parsed-json";

const declined = { kind: "declined", severity: "error" } as const;
const retry = { kind: "retry", severity: "error" } as const;

/** A saved-card failure's disposition: Nexi redelivers what a retry can settle. */
const savedCardFailureDisposition = {
  unavailable: retry,
  card_failed: declined,
  enrollment_limit: declined,
  enrollment_unresolved: declined,
} satisfies Record<SavedCardError["code"], WebhookDisposition>;

const refuse = (
  code: string,
  disposition: WebhookDisposition,
  details?: Readonly<Record<string, string>>
) =>
  new WebhookRefusal({
    disposition,
    code: `nexi_cards_webhook_${code}`,
    ...(details && { details }),
  });

// Neither the body nor the decoding issue enters the refusal, as neither
// enters the logs.
const parseFailed = () =>
  refuse("parse_failed", { kind: "rejected", status: 400, severity: "error" });

const refuseFailure = (
  failure: SavedCardError | CustomerAccountAccessError
) => {
  if (failure instanceof SavedCardError) {
    return refuse(failure.code, savedCardFailureDisposition[failure.code]);
  }
  // Other work holding the account's lock lets go, so a retry settles the
  // enrollment; an account that is no longer active never will.
  return failure.reason === "unavailable"
    ? refuse("account_unavailable", retry)
    : refuse("account_refused", declined, { reason: failure.reason });
};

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
    // Without its token a notification can't be matched to an enrollment, so
    // nothing is read, changed, or sent to Nexi.
    if (securityToken === undefined) {
      return yield* refuse("missing_security_token", declined);
    }
    const outcome = yield* Effect.flatMap(SavedCardService, (cards) =>
      cards.reconcileEnrollmentByOrderId(operation.orderId, securityToken)
    ).pipe(Effect.mapError(refuseFailure));
    // An unknown order and a token that doesn't match read alike.
    if (outcome === "not_found") {
      return yield* refuse("unknown_enrollment", declined);
    }
    yield* Effect.logInfo("Saved card webhook processed", { outcome });
    return {};
  }
);

/**
 * POST /api/webhooks/nexi/cards
 *
 * Receives Nexi's notifications about saved-card enrollments and settles the
 * enrollment the notification's security token matches.
 */
export const POST = defineWebhookRoute(
  {
    operation: "account.saved-card.webhook",
    failureMessage: "Saved card webhook processing failed",
  },
  (request) =>
    settleNotifiedEnrollment(request).pipe(
      Effect.provide(SavedCardService.Live)
    )
);
