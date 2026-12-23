import type { DotyposCustomerId } from "@deskohub/dotypos";
import {
  CustomerAccountAccessError,
  type CustomerAccountId,
  customerAccountUnavailable,
  mapCustomerAccountFailure,
} from "@deskohub/workspace-domain/features/account/customer-account";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect } from "effect";
import type { ReferralSignupIntent } from "../../referrals/signup-intent.repository";
import type { LinkedCustomerAccount } from "../customer-account";
import type {
  CustomerAccountLinkError,
  CustomerAccountLinkRepository,
} from "./customer-account-link.repository";
import { HeldCustomerAccount } from "./customer-account-sections";
import type {
  CustomerDotyposAdapter,
  DotyposCustomerError,
} from "./customer-dotypos-adapter.service";

const accessError = (
  reason: CustomerAccountAccessError["reason"],
  linkReason?: CustomerAccountAccessError["linkReason"]
) =>
  linkReason
    ? new CustomerAccountAccessError({ reason, linkReason })
    : new CustomerAccountAccessError({ reason });

/** The reads and writes the held resolution steps run through. */
export type HeldCustomerAccountLinkSteps = {
  readonly findLink: (
    accountId: CustomerAccountId
  ) => Effect.Effect<DotyposCustomerId | null, CustomerAccountLinkError>;
  /**
   * Whether the account is an app-directory review account, which never
   * links or creates a Dotypos customer.
   */
  readonly isReviewAccount: (
    accountId: CustomerAccountId
  ) => Effect.Effect<boolean, EffectDrizzleQueryError>;
  readonly classify: CustomerDotyposAdapter["Service"]["classifyExactEmailCustomers"];
  readonly claimLink: CustomerAccountLinkRepository["Service"]["claim"];
  readonly pending: CustomerAccountLinkRepository["Service"]["pending"];
  readonly reserve: CustomerAccountLinkRepository["Service"]["reserve"];
  readonly hasPendingProvisioning: CustomerAccountLinkRepository["Service"]["hasPendingProvisioning"];
  readonly reactivate: (
    customerId: DotyposCustomerId,
    provisioningId: string
  ) => Effect.Effect<void, DotyposCustomerError>;
};

/** Sign-in, profile completion and reservation reads use the same claim protocol. */
export const customerAccountLinkSteps = (
  links: CustomerAccountLinkRepository["Service"],
  dotypos: CustomerDotyposAdapter["Service"],
  isReviewAccount: HeldCustomerAccountLinkSteps["isReviewAccount"]
): HeldCustomerAccountLinkSteps => ({
  findLink: links.find,
  isReviewAccount,
  classify: dotypos.classifyExactEmailCustomers,
  claimLink: links.claim,
  pending: links.pending,
  reserve: links.reserve,
  hasPendingProvisioning: links.hasPendingProvisioning,
  reactivate: dotypos.reactivateCustomer,
});

/**
 * How the current account resolved. `autoLinked` is true only when this
 * resolution itself claimed the link to an existing exact-email Dotypos
 * customer; an existing link, including one created by profile completion,
 * reports false.
 */
export type CustomerAccountLinkResolution = {
  readonly account: LinkedCustomerAccount;
  readonly autoLinked: boolean;
};

/**
 * Resolution steps for the account the enclosing section holds: an existing
 * link wins, then one usable exact-email Dotypos customer is reactivated if
 * expired and claimed. No match fails with `not-found`, which leaves profile
 * creation to the caller; every other outcome is the support state. Callers
 * hold the login email's customer lock (`withCustomerEmail`), so no booking or
 * gift creates another customer for it meanwhile. A signup
 * referral is written with the link only when this claim creates it.
 */
export const resolveHeldCustomerAccountLink = Effect.fn(
  "account.resolveHeldCustomerAccountLink"
)(function* (
  dependencies: HeldCustomerAccountLinkSteps,
  signupReferral?: ReferralSignupIntent
) {
  const identity = yield* HeldCustomerAccount;
  const existingCustomerId = yield* dependencies
    .findLink(identity.accountId)
    .pipe(Effect.mapError(mapCustomerAccountFailure("account-link.read")));
  if (existingCustomerId) {
    return {
      account: {
        accountId: identity.accountId,
        dotyposCustomerId: existingCustomerId,
      },
      autoLinked: false,
    } satisfies CustomerAccountLinkResolution;
  }

  // A review account books in its sandbox, so no lookup ever reaches Dotypos.
  const reviewAccount = yield* dependencies
    .isReviewAccount(identity.accountId)
    .pipe(Effect.mapError(mapCustomerAccountFailure("account-link.read")));
  if (reviewAccount) {
    return yield* customerAccountUnavailable("account.review");
  }

  const pending = yield* dependencies
    .pending(identity.accountId)
    .pipe(Effect.mapError(mapCustomerAccountFailure("account-link.read")));
  const match = yield* dependencies
    .classify(identity.email, pending?.customerId)
    .pipe(
      Effect.mapError(mapCustomerAccountFailure("dotypos.customer-lookup"))
    );
  // A missing or ambiguous search result cannot rule out a lost create.
  // Never fall through to a second POST or adopt a different customer.
  if (match.kind !== "matched") {
    if (pending)
      return yield* customerAccountUnavailable("dotypos.customer-lookup");
    return yield* accessError("link-required", match.kind);
  }

  const markers = match.provisioningIds ?? [];
  if (pending) {
    if (
      (pending.customerId !== null &&
        pending.customerId !== match.customerId) ||
      ((pending.customerId === null || match.state === "active") &&
        !markers.includes(pending.id))
    ) {
      return yield* customerAccountUnavailable("dotypos.customer-lookup");
    }
  } else if (
    markers.length &&
    (yield* dependencies
      .hasPendingProvisioning(markers)
      .pipe(Effect.mapError(mapCustomerAccountFailure("account-link.read"))))
  ) {
    // Another account may still be recovering the ID of a lost POST.
    return yield* accessError("link-required", "claimed");
  }

  const provisioningId =
    pending?.id ??
    (match.state === "expired" ? crypto.randomUUID() : undefined);
  if (provisioningId && !pending?.customerId) {
    const reserved = yield* dependencies
      .reserve(identity.accountId, {
        id: provisioningId,
        customerId: match.customerId,
      })
      .pipe(Effect.mapError(mapCustomerAccountFailure("account-link.claim")));
    if (!reserved) return yield* accessError("link-required", "claimed");
  }
  if (match.state === "expired" && provisioningId) {
    yield* dependencies
      .reactivate(match.customerId, provisioningId)
      .pipe(
        Effect.mapError(
          mapCustomerAccountFailure("dotypos.customer-expiration")
        )
      );
  }

  const claimed = yield* dependencies
    .claimLink(
      identity.accountId,
      match.customerId,
      signupReferral,
      provisioningId
    )
    .pipe(Effect.mapError(mapCustomerAccountFailure("account-link.claim")));
  if (claimed.kind === "claimed") {
    return yield* accessError("link-required", "claimed");
  }

  return {
    account: {
      accountId: identity.accountId,
      dotyposCustomerId: claimed.customerId,
    },
    autoLinked: true,
  } satisfies CustomerAccountLinkResolution;
});
