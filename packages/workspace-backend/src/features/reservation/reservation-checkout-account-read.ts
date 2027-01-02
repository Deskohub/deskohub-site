import { CustomerAccountAccessError } from "@deskohub/workspace-domain/features/account/customer-account";
import type {
  ReservationCheckoutAccount,
  ReservationExistingCustomer,
} from "@deskohub/workspace-domain/features/reservation/reservation-existing-customer";
import type { WorkspaceReservationKind } from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import { Effect } from "effect";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import {
  type CurrentLinkedAccount,
  CustomerAccountContactService,
} from "../account/backend/customer-account-contact.service";
import { PublishedMarketingConsentLedger } from "../legal/backend/published-marketing-consent-ledger";
import { getReviewAccountContact } from "../review-accounts/review-account-contact";
import { CustomerLastReservationService } from "./backend/customer-last-reservation.service";

type CheckoutStanding = Effect.Success<
  CurrentCustomerAccount["Service"]["peek" | "resolve"]
>;

/**
 * Checkout's own policy over the account's standing. It deliberately differs
 * from the account page's: an account awaiting deletion books as signed out,
 * and an unverified email is unavailable.
 */
const checkoutAccountFor = Effect.fnUntraced(function* <
  Kind extends WorkspaceReservationKind,
>(standing: CheckoutStanding, kind: Kind) {
  switch (standing.kind) {
    case "signed-out":
    case "deletion-pending":
      return {
        status: "signed-out",
      } satisfies ReservationCheckoutAccount<Kind>;
    case "unverified":
      // As the session read reports it, so the page logs it as before.
      return yield* new CustomerAccountAccessError({
        reason: "unverified-email",
      });
    case "review":
      return {
        status: "review-account",
        contact: getReviewAccountContact(standing.session.email),
      } satisfies ReservationCheckoutAccount<Kind>;
    case "unlinked":
      // Only an unreadable review marker leaves an account unlinked here:
      // without knowing it isn't a review account, checkout can't link it.
      return {
        status: "unavailable",
      } satisfies ReservationCheckoutAccount<Kind>;
    case "linked":
      return yield* loadLinkedCheckoutAccount(
        { ...standing.account, email: standing.session.email },
        kind
      );
    case "profile-missing":
      return {
        status: "profile-missing",
        email: standing.session.email,
      } satisfies ReservationCheckoutAccount<Kind>;
    case "support-required":
      return {
        status: "support-required",
      } satisfies ReservationCheckoutAccount<Kind>;
    case "unavailable":
      return yield* standing.failure;
  }
});

/** The session ended or requested deletion since the first read. */
const endedSinceRead = (failure: CustomerAccountAccessError) =>
  failure.reason === "unauthenticated" || failure.reason === "link-required";

const signedOut = { kind: "signed-out" } as const;

/**
 * The standing of an account the first read found unlinked, after it
 * resolves its link. A session that ended or requested deletion since that
 * read books as signed out.
 */
const resolveUnlinkedAccount = CurrentCustomerAccount.pipe(
  Effect.flatMap((current) => current.resolve),
  Effect.catchIf(endedSinceRead, () => Effect.succeed(signedOut)),
  Effect.map(
    (standing): CheckoutStanding =>
      standing.kind === "unavailable" && endedSinceRead(standing.failure)
        ? signedOut
        : standing
  )
);

/** The current customer's checkout account for a form of `kind`. */
export const readReservationCheckoutAccount = Effect.fn(
  "reservation.loadCheckoutAccount"
)(function* <Kind extends WorkspaceReservationKind>(kind: Kind) {
  const current = yield* CurrentCustomerAccount;
  const peeked = yield* current.peek;
  // As on the account page, an account without a link first claims its
  // exact-email Dotypos customer, so a returning customer books with the
  // saved profile instead of creating another one. A linked account never
  // resolves, so it loads without taking the account lock.
  const standing =
    peeked.kind === "unlinked" && peeked.reviewMarker === "absent"
      ? yield* resolveUnlinkedAccount
      : peeked;
  return yield* checkoutAccountFor(standing, kind);
});

const loadLinkedCheckoutAccount = Effect.fn(
  "reservation.loadLinkedCheckoutAccount"
)(function* <Kind extends WorkspaceReservationKind>(
  account: CurrentLinkedAccount,
  kind: Kind
) {
  const customer = yield* loadLinkedExistingCustomer(account, kind);
  return customer
    ? ({
        status: "linked",
        customer,
      } satisfies ReservationCheckoutAccount<Kind>)
    : ({
        status: "profile-missing",
        email: account.email,
      } satisfies ReservationCheckoutAccount<Kind>);
});

/**
 * The profile, last-reservation, and marketing-consent reads each issue a
 * database query (the first two plus a Dotypos call), so a signed-in page load
 * holds at most three pool connections for this step.
 */
const linkedCustomerReadConcurrency = 3;

/**
 * The contact, the last reservation, and the marketing consent need only the
 * account's link, so they load concurrently once it resolves. The contact
 * decides the outcome: when it fails or cannot book, the others are discarded.
 */
export const loadLinkedExistingCustomer = Effect.fn(
  "reservation.loadLinkedExistingCustomer"
)(function* <Kind extends WorkspaceReservationKind>(
  account: CurrentLinkedAccount,
  kind: Kind
) {
  const contacts = yield* CustomerAccountContactService;

  const lastReservations = yield* CustomerLastReservationService;
  const marketingConsents = yield* PublishedMarketingConsentLedger;
  const [contact, lastReservation, hasMarketingConsent] = yield* Effect.all(
    [
      contacts.linkedContact(account),
      // The remembered options only refine the defaults, so a failure keeps
      // the account card and falls back to the usual defaults.
      lastReservations.load(account.dotyposCustomerId, kind).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Customer last reservation load failed", {
            error,
          })
        ),
        Effect.orElseSucceed(() => null)
      ),
      // An unreadable consent keeps offering the optional checkbox, which
      // never overrides a stored consent or withdrawal.
      marketingConsents.status(account.dotyposCustomerId).pipe(
        Effect.map((status) => status === "active"),
        Effect.tapError((error) =>
          Effect.logWarning("Customer marketing consent load failed", {
            error,
          })
        ),
        Effect.orElseSucceed(() => false)
      ),
    ],
    { concurrency: linkedCustomerReadConcurrency }
  );
  if (!contact) return undefined;

  return {
    contact: {
      name: contact.name,
      email: contact.email,
      phone: contact.phone,
    },
    hasMarketingConsent,
    ...(lastReservation && { lastReservation }),
  } satisfies ReservationExistingCustomer<Kind>;
});

const isNotConfigured = <E>(error: E) =>
  error instanceof CustomerAccountAccessError &&
  error.reason === "not-configured";

/**
 * Answers a checkout account that can't be read, or whose services can't be
 * built, as `unavailable`, so the page offers a retry instead of booking as
 * someone it doesn't know. Without account configuration, every visitor is
 * signed out.
 */
export const answerReservationCheckoutAccount = <
  Kind extends WorkspaceReservationKind,
  E,
  R,
>(
  read: Effect.Effect<ReservationCheckoutAccount<Kind>, E, R>
): Effect.Effect<ReservationCheckoutAccount<Kind>, never, R> =>
  read.pipe(
    Effect.tapError((error) =>
      isNotConfigured(error)
        ? Effect.void
        : Effect.logError("Reservation account contact load failed", { error })
    ),
    Effect.catch(
      (error): Effect.Effect<ReservationCheckoutAccount<Kind>> =>
        Effect.succeed(
          isNotConfigured(error)
            ? { status: "signed-out" }
            : { status: "unavailable" }
        )
    )
  );
