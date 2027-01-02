import "@/shared/testing/workspace-test-env";

import { expect, test } from "bun:test";
import { Effect, Record } from "effect";
import {
  defineWebhookRoute,
  type WebhookRefusal,
} from "@/shared/backend/service-route";
import { CustomerAccountAccessError } from "../customer-account";
import { SavedCardError } from "./saved-card.service";
import {
  type SavedCardWebhookFailure,
  savedCardServiceRefusal,
  savedCardWebhookDisposition,
  savedCardWebhookRefusal,
} from "./saved-card-webhook-disposition";

const pinned = {
  parse_failed: [400, "error"],
  // A notification without a security token, or whose token matches no
  // enrollment, is declined before anything is read, changed, or sent to
  // Nexi, so Nexi stops retrying it.
  missing_security_token: [202, "error"],
  unknown_enrollment: [202, "error"],
  unavailable: [500, "error"],
  card_failed: [202, "error"],
  enrollment_limit: [202, "error"],
  enrollment_unresolved: [202, "error"],
  account_unavailable: [500, "error"],
  account_not_configured: [202, "error"],
  account_unauthenticated: [202, "error"],
  account_unverified_email: [202, "error"],
  account_link_required: [202, "error"],
} as const satisfies Record<
  SavedCardWebhookFailure,
  readonly [number, "error" | "fatal"]
>;

let refusal: WebhookRefusal;
const POST = defineWebhookRoute(
  { operation: "test.savedCardWebhookDisposition", failureMessage: "Unused" },
  () => Effect.fail(refusal)
);

const answer = async (next: WebhookRefusal) => {
  refusal = next;
  const response = await POST(new Request("https://workspace.test"));
  return { status: response.status, body: await response.json() };
};

test.each(Record.toEntries(pinned))(
  "answers %s with its pinned status and severity",
  async (failure, [status, severity]) => {
    expect(await answer(savedCardWebhookRefusal(failure))).toEqual({
      status,
      body: {
        error: "Webhook processing failed",
        code: `nexi_cards_webhook_${failure}`,
      },
    });
    expect(savedCardWebhookDisposition(failure).severity).toBe(severity);
  }
);

test.each([
  [new SavedCardError({ code: "unavailable" }), "unavailable"],
  [new SavedCardError({ code: "card_failed" }), "card_failed"],
  [new SavedCardError({ code: "enrollment_limit" }), "enrollment_limit"],
  [
    new SavedCardError({ code: "enrollment_unresolved" }),
    "enrollment_unresolved",
  ],
  [
    new CustomerAccountAccessError({ reason: "unavailable" }),
    "account_unavailable",
  ],
  [
    new CustomerAccountAccessError({ reason: "not-configured" }),
    "account_not_configured",
  ],
  [
    new CustomerAccountAccessError({ reason: "unauthenticated" }),
    "account_unauthenticated",
  ],
  [
    new CustomerAccountAccessError({ reason: "unverified-email" }),
    "account_unverified_email",
  ],
  [
    new CustomerAccountAccessError({ reason: "link-required" }),
    "account_link_required",
  ],
] as const)(
  "refuses the service failure %o as %s",
  async (failure, expected: SavedCardWebhookFailure) => {
    expect(await answer(savedCardServiceRefusal(failure))).toEqual(
      await answer(savedCardWebhookRefusal(expected))
    );
  }
);
