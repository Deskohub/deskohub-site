import { AresLookupService } from "@deskohub/ares";
import { customerProfileSchemas } from "@deskohub/workspace-customer-api";
import {
  CustomerAccountAccessError,
  CustomerAccountFailureCause,
  isCustomerAccountRefusal,
} from "@deskohub/workspace-domain/features/account/customer-account";
import {
  AccountAccessRefused,
  AccountRpcs,
  Caller,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Ref, Schema } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { ContainerDotypos } from "../../shared/container-dotypos";
import {
  checkoutAccountAuthentication,
  checkoutReferralService,
} from "../checkout/checkout-discount-runtime";
import { ReferralRelease } from "../referrals/referral.service";
import { ReferralReleaseGate } from "../referrals/referral-release-gate";
import { ReferralReleaseGateForRun } from "../referrals/referral-release-gate-run";
import {
  makeRememberedReferral,
  RememberedReferral,
} from "../referrals/remembered-referral.service";
import { ReferralSignupIntentRepository } from "../referrals/signup-intent.repository";
import { decideReleaseForCaller } from "./auth/caller-release";
import { RpcAccountDeletionEndpoint } from "./auth/container-account-deletion-endpoint";
import { saveAccountLocalePreference } from "./auth/customer-locale-preference";
import { callerSession } from "./auth/rpc-session";
import { accountCustomerLinkFor } from "./backend/account-customer-link";
import { CompanyLookupService } from "./backend/company-lookup.service";
import {
  type CustomerAccountDeletionOutcome,
  requestAccountDeletion,
} from "./backend/current-account-deletion";
import { CurrentCustomerAccount } from "./backend/current-customer-account";
import { CustomerAccountLinkRepository } from "./backend/customer-account-link.repository";
import { CustomerAccountSections } from "./backend/customer-account-sections";
import { CustomerDotyposAdapter } from "./backend/customer-dotypos-adapter.service";
import { CustomerProfileService } from "./backend/customer-profile.service";
import {
  completeCurrentCustomerProfile,
  updateCurrentCustomerProfile,
} from "./backend/customer-profile-saving";
import { rpcCurrentCustomerAccount } from "./backend/rpc-current-customer-account";
import { requireVerifiedSession } from "./backend/verified-customer-session";

/**
 * The account refusal as the website's account sections classify it. Any
 * other failure, such as an unconfigured provider, is unavailable.
 */
export const accountAccessRefused = (error: { readonly _tag: string }) =>
  error instanceof CustomerAccountAccessError
    ? new AccountAccessRefused({
        reason: error.reason,
        linkReason: error.linkReason,
        code:
          error.cause instanceof CustomerAccountFailureCause
            ? error.cause.code
            : undefined,
      })
    : new AccountAccessRefused({ reason: "unavailable" });

/** Answers a failed account call; the account's own refusals are no fault. */
export const orAccountAccessRefused = answerFailure(
  accountAccessRefused,
  isCustomerAccountRefusal
);

/** The caller sent a profile that isn't one, which is no fault. */
const invalidProfile = answerFailure(
  () => new AccountAccessRefused({ reason: "unavailable" }),
  () => true
);

/** The referral release for the caller, decided once per save. */
const referralRelease = Layer.unwrap(
  Effect.map(
    decideReleaseForCaller(
      ReferralReleaseGate.isOpen.pipe(Effect.provide(ReferralReleaseGateForRun))
    ),
    (open) =>
      Layer.merge(
        ReferralReleaseGate.fromDecision(open),
        Layer.succeed(ReferralRelease, Effect.succeed(open))
      )
  )
);

const profileLayer = Layer.mergeAll(
  rpcCurrentCustomerAccount,
  CustomerProfileService.Default.pipe(
    Layer.provide(CustomerAccountSections.Default),
    Layer.provide(CustomerAccountLinkRepository.Default),
    Layer.provide(checkoutAccountAuthentication),
    Layer.provide(CustomerDotyposAdapter.Default),
    Layer.provide(ContainerDotypos)
  ),
  checkoutReferralService.pipe(Layer.provide(ContainerDotypos)),
  ReferralSignupIntentRepository.Default
).pipe(Layer.provideMerge(referralRelease));

/**
 * The website keeps the remembered referral cookie: the code arrives in the
 * payload, and a forget is recorded so the website clears the cookie.
 */
const forwardedRememberedReferral = (
  code: string | undefined,
  forgotten: Ref.Ref<boolean>
) =>
  Layer.effect(
    RememberedReferral,
    makeRememberedReferral({
      read: Effect.succeed(code),
      write: () => Effect.void,
      clear: Ref.set(forgotten, true),
    })
  );

/** The caller's forwarded cookies, which carry the session to delete. */
const callerCookieHeaders = Effect.map(
  Caller,
  ({ cookie }) => new Headers(cookie === undefined ? {} : { cookie })
);

/**
 * The deletion as the website applies it: the Set-Cookie headers that clear
 * the session, and the PostHog person anonymisation the website runs after
 * its response, which only a deletion carries. The container sends none
 * itself: it can't run work after its response.
 */
const accountDeletion = (outcome: CustomerAccountDeletionOutcome) =>
  outcome.status === "deleted"
    ? {
        deletion: { status: outcome.status },
        setCookies: outcome.setCookies,
        personAnonymisation: {
          reason: "deleted-account" as const,
          accountId: outcome.accountId,
        },
      }
    : {
        deletion: { status: outcome.status },
        setCookies: [],
        personAnonymisation: null,
      };

export const AccountRpcHandlers = AccountRpcs.toLayer(
  AccountRpcs.of({
    "Account.updateProfile": ({ phoneRegion, profile }) =>
      Schema.decodeUnknownEffect(customerProfileSchemas(phoneRegion).save)(
        profile
      ).pipe(
        invalidProfile,
        Effect.flatMap((save) =>
          collectCacheInvalidation(
            updateCurrentCustomerProfile(save).pipe(
              Effect.provide(profileLayer)
            )
          ).pipe(orAccountAccessRefused)
        )
      ),
    "Account.completeProfile": Effect.fnUntraced(function* ({
      phoneRegion,
      profile,
      rememberedReferralCode,
    }) {
      const save = yield* Schema.decodeUnknownEffect(
        customerProfileSchemas(phoneRegion).completionSave
      )(profile).pipe(invalidProfile);
      const forgotten = yield* Ref.make(false);
      const { result, invalidated } = yield* collectCacheInvalidation(
        completeCurrentCustomerProfile(save).pipe(
          Effect.provide(
            forwardedRememberedReferral(rememberedReferralCode, forgotten).pipe(
              Layer.provideMerge(profileLayer)
            )
          )
        )
      ).pipe(orAccountAccessRefused);
      return {
        result: {
          completion: result,
          forgetRememberedReferral: yield* Ref.get(forgotten),
        },
        invalidated,
      };
    }),
    // The verified session, not an active account: the section's recheck
    // refuses a pending deletion under the lock, as the website's save does.
    "Account.updateLocalePreference": ({ locale }) =>
      collectCacheInvalidation(
        Effect.flatMap(requireVerifiedSession, (user) =>
          saveAccountLocalePreference(user.accountId, locale)
        ).pipe(
          Effect.as({ status: "saved" } as const),
          Effect.provide(
            Layer.mergeAll(
              checkoutAccountAuthentication,
              CustomerAccountSections.Default.pipe(
                Layer.provide(CustomerAccountLinkRepository.Default),
                Layer.provide(checkoutAccountAuthentication)
              )
            )
          )
        )
      ).pipe(orAccountAccessRefused),
    "Account.lookupAresBusiness": ({ ico }) =>
      Effect.flatMap(CompanyLookupService, (companies) =>
        companies.lookup(ico)
      ).pipe(
        Effect.provide(
          CompanyLookupService.Default.pipe(
            Layer.provide(
              Layer.merge(rpcCurrentCustomerAccount, AresLookupService.Live)
            )
          )
        ),
        orAccountAccessRefused
      ),
    // The verified session, not an active account: a pending deletion must
    // be able to retry. Every outcome is a result.
    "Account.deleteAccount": () =>
      collectCacheInvalidation(
        requestAccountDeletion(callerCookieHeaders).pipe(
          Effect.map(accountDeletion),
          Effect.provide(
            Layer.merge(
              checkoutAccountAuthentication,
              RpcAccountDeletionEndpoint
            )
          )
        )
      ),
    "Account.customerLink": () =>
      CurrentCustomerAccount.pipe(
        Effect.flatMap((current) => current.peek),
        Effect.flatMap(accountCustomerLinkFor),
        Effect.provide(rpcCurrentCustomerAccount),
        orAccountAccessRefused
      ),
    // The session the caller context resolved: deletion-pending and review
    // sessions keep their preference, as `findSavedLocalePreference` does;
    // a guest or an unverified email has none, and a failed read is logged
    // and answers none.
    "Account.savedLocalePreference": () =>
      callerSession.pipe(
        Effect.map((session) => session?.customer.locale ?? null),
        Effect.catchTag("CallerEmailUnverified", () => Effect.succeed(null)),
        Effect.tapError(() =>
          Effect.logWarning(
            "The saved language preference could not be read; using the guest locale chain.",
            { code: "account.locale-preference.read" }
          )
        ),
        Effect.orElseSucceed(() => null)
      ),
  })
);
