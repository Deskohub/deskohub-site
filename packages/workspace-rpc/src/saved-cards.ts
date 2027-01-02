import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { AccountAccessRefused, RequireCustomerApiHost } from "./account";
import { Mutation } from "./cache-tags";
import { CallerContext } from "./caller";
import { PayStateRejected, PayStateToken } from "./checkout";

/**
 * Why a saved-card operation was refused or failed:
 *
 * - `unavailable`: the card provider or the database didn't answer, saved
 *   cards aren't released to the caller, or the host has no card vault.
 * - `card_failed`: the provider refused to open the card verification.
 * - `enrollment_limit`: too many card verifications are still open.
 * - `enrollment_unresolved`: an open card verification could still save a card.
 * - `already_started`: this `requestId` already created its card verification.
 *   Only the first answer carried its page, so starting again takes a new
 *   `requestId`.
 *
 * After `unavailable`, or no answer at all, send the same `requestId` again.
 */
export class SavedCardRefused extends Schema.TaggedError<SavedCardRefused>()(
  "SavedCardRefused",
  {
    code: Schema.Literals([
      "unavailable",
      "card_failed",
      "enrollment_limit",
      "enrollment_unresolved",
      "already_started",
    ]),
  }
) {}

const SavedCardsError = Schema.Union([AccountAccessRefused, SavedCardRefused]);

const ContractId = Schema.NonEmptyString.check(Schema.isMaxLength(18));

/** A saved card: its contract reference and masked display facts only. */
const SavedCard = Schema.Struct({
  contractId: ContractId,
  circuit: Schema.optionalKey(Schema.String),
  suffix: Schema.optionalKey(Schema.String),
});

const EnrollmentStatus = Schema.Struct({
  status: Schema.Literals([
    "confirmed",
    "pending",
    "cancelled",
    "failed",
    "not_found",
  ]),
});

const HostedVerification = Schema.Struct({ hostedPage: Schema.NonEmptyString });

/**
 * Names one customer request to add a card. Send the same value when that
 * request is repeated, so it can't open a second card verification. Use a new
 * one after `already_started`, `card_failed` or an opened page.
 */
const requestId = Schema.String.check(Schema.isUUID());

export const StartSavedCardEnrollmentRequest = Schema.Struct({ requestId });

/** `orderId` names the Unlimited pass whose renewal card is replaced. */
export const StartSavedCardReplacementRequest = Schema.Struct({
  orderId: Schema.String.check(Schema.isUUID()),
  requestId,
});

/** `orderId` names the card verification to check. */
export const VerifySavedCardReplacementRequest = Schema.Struct({
  orderId: Schema.NonEmptyString,
});

/** How the customer left the provider's page for card verification `orderId`. */
export const SettleSavedCardEnrollmentRequest = Schema.Struct({
  orderId: Schema.NonEmptyString,
  exit: Schema.Literals(["return", "cancel"]),
});

export const RemoveSavedCardRequest = Schema.Struct({
  contractId: ContractId,
});

export const CheckoutSavedCardsRequest = Schema.Struct({
  payState: PayStateToken,
});

/**
 * Every method acts for the verified session's linked account and answers
 * `AccountAccessRefused` for a session that has none.
 */
export class SavedCardsRpcs extends RpcGroup.make(
  Rpc.make("SavedCards.list", {
    success: Schema.Array(SavedCard),
    error: SavedCardsError,
  }),
  Rpc.make("SavedCards.startEnrollment", {
    payload: StartSavedCardEnrollmentRequest,
    success: Mutation(HostedVerification),
    error: SavedCardsError,
  }),
  // Replacing a renewal card doesn't depend on the saved-card release.
  Rpc.make("SavedCards.startReplacement", {
    payload: StartSavedCardReplacementRequest,
    success: Mutation(HostedVerification),
    error: SavedCardsError,
  }),
  // An order that isn't this account's renewal card replacement is `not_found`.
  Rpc.make("SavedCards.verifyReplacement", {
    payload: VerifySavedCardReplacementRequest,
    success: Mutation(EnrollmentStatus),
    error: SavedCardsError,
  }),
  // Another account's order is `not_found`, like an unknown one. Only the
  // session's own admission answers `AccountAccessRefused`: nothing was
  // settled then. Any later failure is a `SavedCardRefused`, and the
  // verification stays open.
  Rpc.make("SavedCards.settleEnrollment", {
    payload: SettleSavedCardEnrollmentRequest,
    success: Mutation(EnrollmentStatus),
    error: SavedCardsError,
  }),
  // Removing a card twice, or one the account doesn't have, changes nothing.
  Rpc.make("SavedCards.remove", {
    payload: RemoveSavedCardRequest,
    success: Mutation(Schema.Struct({ status: Schema.Literal("removed") })),
    error: SavedCardsError,
  }),
  // A Pay link proves no account ownership: everyone but the order's author
  // sees no cards, as does an order that can't be paid with one.
  Rpc.make("SavedCards.checkoutCards", {
    payload: CheckoutSavedCardsRequest,
    success: Schema.Array(SavedCard),
    error: Schema.Union([
      AccountAccessRefused,
      PayStateRejected,
      SavedCardRefused,
    ]),
  })
)
  .middleware(CallerContext)
  .middleware(RequireCustomerApiHost) {}
