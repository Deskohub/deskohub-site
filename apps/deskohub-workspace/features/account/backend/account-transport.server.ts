import "server-only";

import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  AccountAccessRefused,
  CallerAuthenticationUnavailable,
  CallerDeletionPending,
  CallerEmailUnverified,
  CallerForbidden,
  CallerUnauthenticated,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import { updateTag } from "next/cache";
import { WorkspaceDatabase } from "@/db/database.service";
import { accountCustomerLinkResponseSchema } from "@/features/account/account-customer-link";
import {
  type CustomerProfileCompletionSave,
  type CustomerProfileSave,
  completeCustomerProfileSchema,
  updateCustomerProfileSchema,
} from "@/features/account/contracts";
import {
  CustomerAccountAccessError,
  CustomerAccountFailureCause,
  type CustomerAccountId,
  customerAccountIdSchema,
  customerAccountUnavailable,
} from "@/features/account/customer-account";
import { defaultPhoneRegion } from "@/features/i18n/phone-region";
import { ReferralService } from "@/features/referrals";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import { ReferralSignupIntentRepository } from "@/features/referrals/signup-intent.repository";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { accountBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { accountCustomerLinkFor } from "./account-customer-link";
import { AnalyticsPersonAnonymisation } from "./analytics-person-anonymisation";
import { CustomerAccountDeletionEndpoint } from "./auth/delete-account-endpoint";
import { CompanyLookupService } from "./company-lookup.service";
import {
  type CustomerAccountDeletionOutcome,
  requestCurrentAccountDeletion,
} from "./current-account-deletion";
import { CurrentCustomerAccount } from "./current-customer-account";
import { CustomerAccountSections } from "./customer-account-sections";
import { CustomerAuthentication } from "./customer-authentication.service";
import { saveAccountLocalePreference } from "./customer-locale-preference";
import { CustomerProfileService } from "./customer-profile.service";
import {
  completeCurrentCustomerProfile,
  updateCurrentCustomerProfile,
} from "./customer-profile-saving";
import { requireVerifiedSession } from "./verified-customer-session";

/** The website's own account standing and profile capabilities. */
const profileSavingLayer = Layer.mergeAll(
  CurrentCustomerAccount.Live,
  CustomerProfileService.Live,
  ReferralService.Live,
  ReferralSignupIntentRepository.Live
);

/** The browser's remembered referral code, forgotten once settled. */
const rememberedReferralLayer = RememberedReferral.Cookies.pipe(
  Layer.provide(
    Layer.mergeAll(ReferralService.Live, CurrentCustomerAccount.Live)
  )
);

/** The refusal the backend classified, as the account sections raise it. */
const accountRefusal = ({ reason, linkReason, code }: AccountAccessRefused) =>
  new CustomerAccountAccessError({
    reason,
    linkReason,
    cause:
      code === undefined
        ? undefined
        : new CustomerAccountFailureCause({ code }),
  });

/**
 * A local failure passes through; a remote refusal reads as the account
 * sections raise it, and any transport failure is unavailable.
 */
export const accountFailure = (error: {
  readonly _tag: string;
}): CustomerAccountAccessError => {
  if (error instanceof CustomerAccountAccessError) return error;
  if (error instanceof AccountAccessRefused) return accountRefusal(error);
  if (error instanceof CallerAuthenticationUnavailable) {
    return customerAccountUnavailable("authentication.session");
  }
  if (error instanceof CallerUnauthenticated) {
    return new CustomerAccountAccessError({ reason: "unauthenticated" });
  }
  if (error instanceof CallerDeletionPending) {
    return new CustomerAccountAccessError({
      reason: "link-required",
      linkReason: "deletion-requested",
    });
  }
  if (error instanceof CallerEmailUnverified) {
    return new CustomerAccountAccessError({ reason: "unverified-email" });
  }
  if (error instanceof CallerForbidden) {
    return customerAccountUnavailable("account.review");
  }
  return new CustomerAccountAccessError({ reason: "unavailable" });
};

const refusedRemotely = Effect.mapError(accountFailure);

/** Runs one account RPC as the signed-in customer of this request. */
const callAccount = <A, E>(
  locale: Locale,
  use: Parameters<typeof withWorkspaceRpcClient<A, E>>[2]
) =>
  Effect.gen(function* () {
    const { preview } = yield* accountBackend;
    const headers = yield* currentRequestHeaders;
    return yield* withWorkspaceRpcClient(
      RequestCaller.customer(headers, locale),
      preview,
      use,
      "protected-reservation"
    );
  });

const updateTags = (tags: ReadonlyArray<string>) =>
  Effect.sync(() => {
    for (const tag of tags) updateTag(tag);
  });

/** Saves the profile of the signed-in account. */
export const updateProfileWithTransport = Effect.fnUntraced(function* (
  input: CustomerProfileSave,
  locale: Locale
) {
  const { transport } = yield* accountBackend;
  if (transport === "local") {
    return yield* updateCurrentCustomerProfile(input).pipe(
      Effect.provide(profileSavingLayer)
    );
  }
  const released = yield* ReferralReleaseGate.isOpen;
  const profile = yield* Schema.encodeEffect(
    updateCustomerProfileSchema(locale)
  )(input);
  const { result, invalidated } = yield* callAccount(locale, (client) =>
    client.updateAccountProfile({
      released,
      phoneRegion: defaultPhoneRegion(locale),
      profile,
    })
  );
  yield* updateTags(invalidated);
  return result;
}, refusedRemotely);

/**
 * First-time profile completion. Over RPC the website keeps the remembered
 * referral cookie: it sends the code and clears the cookie when told to.
 */
export const completeProfileWithTransport = Effect.fnUntraced(function* (
  input: CustomerProfileCompletionSave,
  locale: Locale
) {
  const { transport } = yield* accountBackend;
  if (transport === "local") {
    return yield* completeCurrentCustomerProfile(input).pipe(
      Effect.provide(
        Layer.mergeAll(profileSavingLayer, rememberedReferralLayer)
      )
    );
  }
  const released = yield* ReferralReleaseGate.isOpen;
  const profile = yield* Schema.encodeEffect(
    completeCustomerProfileSchema(locale)
  )(input);
  const cookie = RememberedReferral.browserCookie;
  const rememberedReferralCode = yield* cookie.read.pipe(
    Effect.orElseSucceed(() => undefined)
  );
  const { result, invalidated } = yield* callAccount(locale, (client) =>
    client.completeAccountProfile({
      released,
      phoneRegion: defaultPhoneRegion(locale),
      profile,
      rememberedReferralCode,
    })
  );
  yield* updateTags(invalidated);
  if (result.forgetRememberedReferral) {
    yield* cookie.clear.pipe(Effect.ignore);
  }
  return result.completion;
}, refusedRemotely);

/**
 * Saves the locale preference of the verified account under the account
 * lock; the section's recheck refuses a pending deletion.
 */
export const saveLocalePreferenceWithTransport = Effect.fnUntraced(function* (
  locale: Locale,
  requestLocale: Locale
) {
  const { transport } = yield* accountBackend;
  if (transport === "local") {
    return yield* Effect.flatMap(requireVerifiedSession, (user) =>
      saveLocal(user.accountId, locale)
    ).pipe(Effect.provide(CustomerAuthentication.Default));
  }
  const { invalidated } = yield* callAccount(requestLocale, (client) =>
    client.updateAccountLocalePreference({ locale })
  );
  yield* updateTags(invalidated);
}, refusedRemotely);

/**
 * The sections read the session through the authentication the action
 * provides; the Dotypos profile is never touched.
 */
const saveLocal = (accountId: CustomerAccountId, locale: Locale) =>
  saveAccountLocalePreference(accountId, locale).pipe(
    Effect.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        CustomerAccountSections.ForProvidedAuthentication
      )
    )
  );

/** Looks up one Czech company in ARES for the business billing form. */
export const lookupAresBusinessWithTransport = Effect.fnUntraced(function* (
  ico: string,
  locale: Locale
) {
  const { transport } = yield* accountBackend;
  if (transport === "local") {
    return yield* Effect.flatMap(CompanyLookupService, (companies) =>
      companies.lookup(ico)
    ).pipe(Effect.provide(CompanyLookupService.Live));
  }
  return yield* callAccount(locale, (client) =>
    client.lookupAresBusiness({ ico })
  );
}, refusedRemotely);

/** The signed-in account's opaque identifiers for the analytics person. */
export const customerLinkWithTransport = Effect.fnUntraced(function* (
  locale: Locale
) {
  const { transport } = yield* accountBackend;
  if (transport === "local") {
    return yield* CurrentCustomerAccount.pipe(
      Effect.flatMap((current) => current.peek),
      Effect.flatMap(accountCustomerLinkFor),
      Effect.provide(CurrentCustomerAccount.Live)
    );
  }
  const link = yield* callAccount(locale, (client) =>
    client.accountCustomerLink()
  );
  return yield* Schema.decodeUnknownEffect(accountCustomerLinkResponseSchema)(
    link
  );
}, refusedRemotely);

/**
 * A deletion the backend couldn't answer: a session it couldn't accept asks
 * for reauthentication, anything else is a retryable failure, logged by its
 * fixed reason only.
 */
const remoteDeletionFailure = (
  failure: CustomerAccountAccessError
): Effect.Effect<CustomerAccountDeletionOutcome> =>
  failure.reason === "unauthenticated" ||
  failure.reason === "unverified-email" ||
  failure.reason === "link-required"
    ? Effect.succeed({ status: "reauthentication-required" })
    : Effect.logWarning("Customer account deletion did not complete", {
        code: "account.delete.rpc",
        reason: failure.reason,
      }).pipe(Effect.as({ status: "failed" } as const));

/**
 * The backend's deletion as the website applies it. A deletion requests the
 * anonymisation of the deleted account's PostHog person, which the website
 * schedules after its own response: the container can't run work after its
 * response. A deletion without that request breaks the contract.
 */
const applyRemoteDeletion = Effect.fnUntraced(function* ({
  deletion,
  setCookies,
  personAnonymisation,
}: {
  readonly deletion: {
    readonly status: CustomerAccountDeletionOutcome["status"];
  };
  readonly setCookies: ReadonlyArray<string>;
  readonly personAnonymisation: { readonly accountId: string } | null;
}) {
  if (deletion.status !== "deleted") {
    return { status: deletion.status } satisfies CustomerAccountDeletionOutcome;
  }
  if (personAnonymisation === null) {
    return yield* Effect.die(
      new Error("A remote deletion requested no PostHog person anonymisation")
    );
  }
  const accountId = yield* Schema.decodeEffect(customerAccountIdSchema)(
    personAnonymisation.accountId
  ).pipe(Effect.orDie);
  yield* Effect.flatMap(AnalyticsPersonAnonymisation, (anonymisation) =>
    anonymisation.anonymiseDeletedAccount(accountId)
  ).pipe(Effect.provide(AnalyticsPersonAnonymisation.Live));
  return {
    status: "deleted",
    accountId,
    setCookies,
  } satisfies CustomerAccountDeletionOutcome;
});

/**
 * Deletes the signed-in account through Better Auth. Over RPC the backend's
 * Better Auth deletes it with this request's cookies and answers the
 * Set-Cookie headers that clear them, which the action applies.
 */
export const deleteAccountWithTransport = Effect.fnUntraced(function* (
  locale: Locale
) {
  const { transport } = yield* accountBackend;
  if (transport === "local") {
    return yield* requestCurrentAccountDeletion.pipe(
      Effect.provide(
        Layer.merge(
          CustomerAuthentication.Default,
          CustomerAccountDeletionEndpoint.Default
        )
      )
    );
  }
  return yield* callAccount(locale, (client) => client.deleteAccount()).pipe(
    Effect.tap(({ invalidated }) => updateTags(invalidated)),
    Effect.flatMap(({ result }) => applyRemoteDeletion(result)),
    Effect.catch((failure) => remoteDeletionFailure(accountFailure(failure)))
  );
});
