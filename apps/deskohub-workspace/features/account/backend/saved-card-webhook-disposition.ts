import { Match } from "effect";
import {
  type WebhookDisposition,
  WebhookRefusal,
} from "@/shared/backend/service-route";
import type { CustomerAccountAccessError } from "../customer-account";
import type { SavedCardError } from "./saved-card.service";

const declined = { kind: "declined", severity: "error" } as const;
const retry = { kind: "retry", severity: "error" } as const;

/** The failure an account the enrollment belongs to reports, per reason. */
const accountFailure = {
  "not-configured": "account_not_configured",
  unauthenticated: "account_unauthenticated",
  "unverified-email": "account_unverified_email",
  "link-required": "account_link_required",
  unavailable: "account_unavailable",
} as const satisfies Record<
  CustomerAccountAccessError["reason"],
  `account_${string}`
>;

/** Why Workspace didn't settle a Nexi card-enrollment notification. */
export type SavedCardWebhookFailure =
  | "parse_failed"
  | "missing_security_token"
  | "unknown_enrollment"
  | SavedCardError["code"]
  | (typeof accountFailure)[CustomerAccountAccessError["reason"]];

/** Each failure's disposition: Nexi redelivers what a retry can settle. */
const savedCardWebhookDispositions = {
  parse_failed: { kind: "rejected", status: 400, severity: "error" },
  // Refused before anything is read, changed, or sent to Nexi.
  missing_security_token: declined,
  // An unknown order and a token that doesn't match its enrollment read
  // alike, and are refused before anything is changed or sent to Nexi.
  unknown_enrollment: declined,
  unavailable: retry,
  card_failed: declined,
  enrollment_limit: declined,
  enrollment_unresolved: declined,
  // The account section's lock or read failed; a retry settles it. An
  // account that isn't active never will.
  account_unavailable: retry,
  account_not_configured: declined,
  account_unauthenticated: declined,
  account_unverified_email: declined,
  account_link_required: declined,
} as const satisfies Record<SavedCardWebhookFailure, WebhookDisposition>;

export const savedCardWebhookDisposition = (
  failure: SavedCardWebhookFailure
): WebhookDisposition => savedCardWebhookDispositions[failure];

export const savedCardWebhookRefusal = (
  failure: SavedCardWebhookFailure,
  details?: Readonly<Record<string, string>>
) =>
  new WebhookRefusal({
    disposition: savedCardWebhookDisposition(failure),
    code: `nexi_cards_webhook_${failure}`,
    ...(details && { details }),
  });

/**
 * The refusal for a saved-card service failure. Only fixed codes reach the
 * logs, never the provider or database failure behind them.
 */
export const savedCardServiceRefusal = (
  failure: SavedCardError | CustomerAccountAccessError
) =>
  Match.valueTags(failure, {
    SavedCardError: ({ code }) => savedCardWebhookRefusal(code),
    CustomerAccountAccessError: ({ reason, cause }) =>
      savedCardWebhookRefusal(
        accountFailure[reason],
        cause && { failureCode: cause.code }
      ),
  });
