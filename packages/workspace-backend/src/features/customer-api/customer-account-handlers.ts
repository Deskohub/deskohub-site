import { NexiContractIdSchema, NexiOrderIdSchema } from "@deskohub/nexi";
import {
  type AccountPasskey,
  CurrentCustomerSession,
  type CustomerAccountState,
  type CustomerAgentConnection,
  type CustomerAnalyticsConsentSync,
  type CustomerAnalyticsPreference,
  type CustomerAnalyticsPreferenceSaved,
  CustomerDataExportUnavailable,
  CustomerMarketingPreferencesRejected,
  CustomerSavedPaymentMethodsUnavailable,
  CustomerServiceUnavailable,
  type CustomerSession,
  CustomerSessionRequired,
  customerReferralCodeHeader,
  profileCompletionSaveOf,
  profileUpdateSaveOf,
  type RemoveSavedCard as RemoveSavedCardInput,
  type StartSavedCardEnrollment as StartSavedCardEnrollmentInput,
  type VerifySavedCardEnrollment as VerifySavedCardEnrollmentInput,
  WorkspaceCustomerApi,
} from "@deskohub/workspace-customer-api";
import { CustomerAccountAccessError } from "@deskohub/workspace-domain/features/account/customer-account";
import type { CustomerAgentConnection as AgentConnectionRecord } from "@deskohub/workspace-domain/features/account/customer-agent-connections";
import type { AccountPasskey as AccountPasskeyRecord } from "@deskohub/workspace-domain/features/account/passkeys";
import type { MarketingPreferencesState } from "@deskohub/workspace-domain/features/legal/marketing-preferences";
import {
  type ReferralAccountSummary,
  referralAccountOverview,
} from "@deskohub/workspace-domain/features/referrals/account-overview";
import {
  parseInstant,
  temporalInstantToIsoString,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Layer, Match, Option } from "effect";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { runToCompletion } from "../../shared/backend/run-to-completion";
import { currentRequestHeaders } from "../../shared/backend/workspace-request-context";
import { AccountDataExportService } from "../account/backend/account-data-export.service";
import { SavedPaymentMethodsReleaseGate } from "../account/backend/account-release-gates";
import { makeAccountStateLoaders } from "../account/backend/account-state";
import { accountStateCapabilitiesForRun } from "../account/backend/account-state-capabilities";
import { CustomerAgentConnections } from "../account/backend/auth/customer-agent-connections.service";
import { requestAccountDeletion } from "../account/backend/current-account-deletion";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { listCurrentCustomerPasskeys } from "../account/backend/current-customer-passkeys";
import {
  accountReferralSummary,
  currentReferralSummary,
} from "../account/backend/current-referral-summary";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { removeCurrentCustomerAvatar } from "../account/backend/customer-avatar-mutations";
import { CustomerLocalePreference } from "../account/backend/customer-locale-preference.service";
import {
  completeCurrentCustomerProfile,
  updateCurrentCustomerProfile,
} from "../account/backend/customer-profile-saving";
import {
  linkedAccountFailure,
  peekLinkedCustomerAccount,
} from "../account/backend/linked-customer-account";
import {
  isInstalledPreviewSavedCardHost,
  isInstalledPreviewSavedCardRuntime,
  previewSavedCardsUnavailable,
} from "../account/backend/saved-card/preview-saved-card";
import { SavedCardService } from "../account/backend/saved-card/saved-card.service";
import { acknowledgeCurrentSignupReferral } from "../account/backend/signup-referral";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import type {
  AccountAnalyticsDecisionForDevice,
  DeviceAnalyticsChoice,
} from "../legal/backend/analytics-consent-decisions";
import {
  readAnalyticsPreference,
  saveAnalyticsPreference,
} from "../legal/backend/analytics-consent-preference";
import { syncAppAnalyticsConsent } from "../legal/backend/app-analytics-consent";
import {
  MarketingPreferences,
  MarketingPreferencesMutationError,
} from "../legal/backend/marketing-preferences.service";
import { RememberedReferral } from "../referrals/remembered-referral.service";
import { CustomerAccountLayers } from "./customer-account-layers";
import {
  answerCustomerApiFailure,
  answerSessionApiFailure,
  answerUnavailable,
} from "./customer-api-failure";
import { customerAvatarUploadHandler } from "./customer-avatar-upload";
import { answerFileDownload } from "./customer-file-download";

/**
 * The account group's handlers. Each endpoint builds its operation's Layers
 * from `CustomerAccountLayers` and answers every failure with the
 * contract's fixed public errors. An endpoint whose Layers carry a release
 * gate provides them inside its own handler, so the gate decides for its
 * request alone; the others keep nothing for a request.
 */
export const CustomerAccountApiHandlers = HttpApiBuilder.group(
  WorkspaceCustomerApi,
  "account",
  Effect.fn(function* (handlers) {
    const { services, releases, host, savedPaymentMethodsRelease } =
      yield* CustomerAccountLayers;
    const installedPreviewAtBuild = isInstalledPreviewSavedCardHost(
      yield* Effect.context<never>()
    );
    const savedCardsSupported = installedPreviewAtBuild
      ? Effect.succeed(false)
      : Effect.gen(function* () {
          if (yield* isInstalledPreviewSavedCardRuntime) return false;
          return yield* host.savedCardsSupported;
        });
    // The referral overview, its links at this deployment's origin.
    const referralOverview = (summary: ReferralAccountSummary) =>
      Effect.map(host.callbackOrigin, (origin) =>
        referralAccountOverview(summary, origin)
      );
    const { loadAccountState } = makeAccountStateLoaders({
      avatarUploadsDirectly: host.avatarUploadsDirectly,
      referralOverview: (account) =>
        accountReferralSummary(account).pipe(Effect.flatMap(referralOverview)),
    });
    // The authentication the session middleware read the request through.
    const authentication = Layer.succeed(
      CustomerAuthentication,
      yield* CustomerAuthentication
    );
    // The session's account standing and profile service, read through that
    // authentication.
    const currentAccount = services.currentAccount.pipe(
      Layer.provide(authentication)
    );
    const profile = services.profile.pipe(Layer.provide(authentication));
    const savedCardSessionServices = Layer.mergeAll(
      authentication,
      currentAccount
    );
    const savedCardReleaseServices = Layer.merge(
      savedCardSessionServices,
      savedPaymentMethodsRelease
    );

    /**
     * What a profile save reads: the session, its account's Dotypos
     * customer and profile, and, for an account that isn't linked yet, the
     * referral program its creation consults.
     */
    const profileServices = Layer.mergeAll(
      authentication,
      currentAccount,
      profile,
      services.referrals,
      services.signupIntents
    );
    const profileSaving = profileServices.pipe(
      Layer.provideMerge(releases.referralRelease)
    );

    /**
     * What a profile completion reads beyond a save: the referral code the
     * client remembers, which this request only reads, and the session's
     * customer for its order bookers.
     */
    const profileCompletion = (rememberedCode: string | undefined) =>
      RememberedReferral.fromClient(rememberedCode).pipe(
        Layer.provideMerge(profileServices),
        Layer.provideMerge(releases.referralRelease)
      );

    /** Marketing preferences under the signed-in account's authority. */
    const marketingPreferences = Layer.mergeAll(
      services.marketingPreferences,
      currentAccount,
      services.consentLedger
    );

    /** The analytics consent ledger under the signed-in account's authority. */
    const analyticsConsent = Layer.mergeAll(
      authentication,
      currentAccount,
      services.analyticsConsentLedger
    );

    const getSavedCards = Effect.fn("customerApi.getSavedCards")(function* () {
      if (!(yield* savedCardsSupported)) {
        return { enabled: false, cards: [] };
      }
      const enabled = yield* SavedPaymentMethodsReleaseGate.isOpen;
      if (!enabled) return { enabled: false, cards: [] };
      const current = yield* CurrentCustomerAccount;
      const standing = yield* current.peek;
      if (
        standing.kind === "unlinked" ||
        standing.kind === "review" ||
        standing.kind === "deletion-pending"
      ) {
        return { enabled: false, cards: [] };
      }
      if (standing.kind === "unavailable") {
        return yield* Effect.fail(standing.failure);
      }
      if (standing.kind !== "linked") {
        return yield* Effect.fail(linkedAccountFailure(standing));
      }
      const cards = yield* Effect.gen(function* () {
        const saved = yield* SavedCardService;
        return yield* runToCompletion(
          saved.listCards(standing.account.accountId)
        );
      }).pipe(Effect.provide(services.savedCards));
      return { enabled: true, cards };
    });

    const startSavedCardEnrollment = Effect.fn(
      "customerApi.startSavedCardEnrollment"
    )(function* (payload: StartSavedCardEnrollmentInput) {
      if (
        !(yield* savedCardsSupported) ||
        !(yield* SavedPaymentMethodsReleaseGate.isOpen)
      ) {
        return yield* Effect.fail(new CustomerSavedPaymentMethodsUnavailable());
      }
      const linked = yield* peekLinkedCustomerAccount;
      return yield* Effect.flatMap(SavedCardService, (saved) =>
        saved.startEnrollment(
          linked.accountId,
          payload.locale,
          undefined,
          payload.returnTarget
        )
      ).pipe(Effect.provide(services.savedCards));
    });

    const verifySavedCardEnrollment = Effect.fn(
      "customerApi.verifySavedCardEnrollment"
    )(function* (payload: VerifySavedCardEnrollmentInput) {
      const linked = yield* peekLinkedCustomerAccount;
      if (!(yield* savedCardsSupported)) {
        return yield* previewSavedCardsUnavailable();
      }
      const orderId = NexiOrderIdSchema.make(payload.orderId);
      const status = yield* Effect.flatMap(SavedCardService, (saved) =>
        payload.cancelled
          ? saved.cancelEnrollment(linked.accountId, orderId)
          : saved.verifyEnrollment(linked.accountId, orderId)
      ).pipe(Effect.provide(services.savedCards));
      return { status };
    });

    const removeSavedCard = Effect.fn("customerApi.removeSavedCard")(function* (
      payload: RemoveSavedCardInput
    ) {
      if (
        !(yield* savedCardsSupported) ||
        !(yield* SavedPaymentMethodsReleaseGate.isOpen)
      ) {
        return yield* Effect.fail(new CustomerSavedPaymentMethodsUnavailable());
      }
      const linked = yield* peekLinkedCustomerAccount;
      yield* Effect.flatMap(SavedCardService, (saved) =>
        saved.removeCard(
          linked.accountId,
          NexiContractIdSchema.make(payload.contractId)
        )
      ).pipe(Effect.provide(services.savedCards));
      return { status: "removed" as const };
    });

    return (
      handlers
        .handle("getAccount", ({ headers }) =>
          loadAccountState.pipe(
            Effect.provide(
              accountStateCapabilitiesForRun(
                { referralCode: headers[customerReferralCodeHeader] },
                { ...services, authentication },
                releases
              )
            ),
            Effect.flatMap(answerAccountState),
            Effect.provide(services.roleGrants)
          )
        )
        .handle("getSavedCards", () =>
          getSavedCards().pipe(
            Effect.provide(savedCardReleaseServices),
            answerCustomerApiFailure("customerApi.getSavedCards")
          )
        )
        .handle("startSavedCardEnrollment", ({ payload }) =>
          startSavedCardEnrollment(payload).pipe(
            Effect.provide(savedCardReleaseServices),
            answerCustomerApiFailure("customerApi.startSavedCardEnrollment")
          )
        )
        .handle("verifySavedCardEnrollment", ({ payload }) =>
          verifySavedCardEnrollment(payload).pipe(
            Effect.provide(savedCardSessionServices),
            answerCustomerApiFailure("customerApi.verifySavedCardEnrollment")
          )
        )
        .handle("removeSavedCard", ({ payload }) =>
          removeSavedCard(payload).pipe(
            Effect.provide(savedCardReleaseServices),
            answerCustomerApiFailure("customerApi.removeSavedCard")
          )
        )
        .handle("updateProfile", ({ payload }) =>
          profileUpdateSaveOf(payload).pipe(
            Effect.flatMap(updateCurrentCustomerProfile),
            Effect.provide(profileSaving),
            answerCustomerApiFailure("customerApi.updateProfile")
          )
        )
        // The session's account saves its own language, as the web language
        // switcher does; it isn't Dotypos data, so no profile is needed.
        .handle("updateLocale", ({ payload: { locale } }) =>
          Effect.flatMap(CurrentCustomerSession, ({ accountId }) =>
            Effect.flatMap(CustomerLocalePreference, (preference) =>
              preference.save(accountId, locale)
            )
          ).pipe(
            Effect.provide(
              services.localePreference.pipe(Layer.provide(authentication))
            ),
            answerCustomerApiFailure("customerApi.updateLocale"),
            Effect.as({ locale })
          )
        )
        .handle("completeProfile", ({ headers, payload }) =>
          profileCompletionSaveOf(payload).pipe(
            Effect.flatMap(completeCurrentCustomerProfile),
            Effect.provide(
              profileCompletion(headers[customerReferralCodeHeader])
            ),
            answerCustomerApiFailure("customerApi.completeProfile")
          )
        )
        .handle("uploadAvatar", yield* customerAvatarUploadHandler)
        .handle("removeAvatar", () =>
          removeCurrentCustomerAvatar().pipe(
            Effect.provide(
              Layer.mergeAll(
                authentication,
                currentAccount,
                services.avatar,
                releases.avatarRelease
              )
            ),
            answerCustomerApiFailure("customerApi.removeAvatar"),
            Effect.flatMap(({ status }) =>
              Match.value(status).pipe(
                Match.when("removed", () => Effect.void),
                // The image provider couldn't confirm it; removing again is
                // safe.
                Match.when("retryable", () =>
                  answerUnavailable("customerApi.removeAvatar", {
                    outcome: status,
                  })
                ),
                Match.exhaustive
              )
            )
          )
        )
        .handle("listPasskeys", () =>
          listCurrentCustomerPasskeys.pipe(
            Effect.provide(
              Layer.mergeAll(
                authentication,
                services.passkeys,
                releases.passkeyRelease
              )
            ),
            answerSessionApiFailure("customerApi.listPasskeys"),
            Effect.map((passkeys) => passkeys.map(answerPasskey))
          )
        )
        .handle("listAssistantConnections", () =>
          Effect.flatMap(
            CustomerAgentConnections,
            (assistants) => assistants.list
          ).pipe(
            Effect.provide(Layer.mergeAll(authentication, services.assistants)),
            answerSessionApiFailure("customerApi.listAssistantConnections"),
            Effect.map((connections) => connections.map(answerAgentConnection))
          )
        )
        .handle("getMarketingPreferences", () =>
          Effect.flatMap(
            MarketingPreferences,
            (preferences) => preferences.read
          ).pipe(
            Effect.provide(marketingPreferences),
            failWithMarketingAccountFailure,
            answerCustomerApiFailure("customerApi.getMarketingPreferences"),
            Effect.flatMap(answerMarketingPreferences)
          )
        )
        .handle(
          "saveMarketingPreferences",
          ({ payload: { context, granted, locale } }) =>
            Effect.flatMap(MarketingPreferences, (preferences) =>
              preferences.save({ source: "account", context, granted, locale })
            ).pipe(
              Effect.provide(marketingPreferences),
              failWithMarketingAccountFailure,
              answerCustomerApiFailure("customerApi.saveMarketingPreferences"),
              Effect.flatMap(answerMarketingPreferencesSave)
            )
        )
        .handle("syncAnalyticsConsent", ({ payload: { choice, locale } }) =>
          syncAppAnalyticsConsent({
            // A date that names no instant leaves the choice undated, as
            // a consent cookie without a valid timestamp does.
            choice: Option.map(
              Option.fromNullishOr(choice),
              (made): DeviceAnalyticsChoice => ({
                decision: made.analytics ? "grant" : "withdraw",
                locale,
                decidedAt: parseInstant(made.decidedAt),
              })
            ),
          }).pipe(
            Effect.provide(analyticsConsent),
            answerCustomerApiFailure("customerApi.syncAnalyticsConsent"),
            Effect.map(answerAnalyticsConsentSync)
          )
        )
        .handle("getAnalyticsPreference", () =>
          readAnalyticsPreference().pipe(
            Effect.flatMap((state) =>
              state.status === "available"
                ? Effect.succeed<CustomerAnalyticsPreference>({
                    granted: state.granted,
                  })
                : signedOutAnalyticsAccount
            ),
            Effect.provide(analyticsConsent),
            answerCustomerApiFailure("customerApi.getAnalyticsPreference")
          )
        )
        .handle("saveAnalyticsPreference", ({ payload: { granted, locale } }) =>
          saveAnalyticsPreference({ granted, locale }).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => signedOutAnalyticsAccount,
                onSome: ({ decidedAt }) =>
                  Effect.succeed<CustomerAnalyticsPreferenceSaved>({
                    granted,
                    decidedAt: temporalInstantToIsoString(decidedAt),
                  }),
              })
            ),
            Effect.provide(
              Layer.mergeAll(
                analyticsConsent,
                services.analyticsPersonAnonymisation
              )
            ),
            answerCustomerApiFailure("customerApi.saveAnalyticsPreference")
          )
        )
        .handle("getReferrals", () =>
          currentReferralSummary().pipe(
            Effect.flatMap(referralOverview),
            Effect.provide(
              Layer.mergeAll(
                authentication,
                currentAccount,
                services.referrals
              ).pipe(Layer.provideMerge(releases.referralRelease))
            ),
            answerCustomerApiFailure("customerApi.getReferrals")
          )
        )
        .handle("acknowledgeSignupReferral", () =>
          acknowledgeCurrentSignupReferral().pipe(
            Effect.provide(
              Layer.mergeAll(
                authentication,
                currentAccount,
                services.signupIntents,
                releases.referralRelease
              )
            ),
            answerCustomerApiFailure("customerApi.acknowledgeSignupReferral"),
            Effect.asVoid
          )
        )
        // The website's archive download over the request's session. The
        // archive is read for this request only, so it stops with the client.
        .handle("getDataExport", () =>
          Effect.flatMap(
            AccountDataExportService,
            (exports) => exports.download
          ).pipe(
            Effect.provide(
              services.dataExport.pipe(Layer.provide(authentication))
            ),
            Effect.catchTags(
              {
                AccountDataExportUnavailableError: () =>
                  Effect.fail(new CustomerDataExportUnavailable()),
              },
              // The service already logged a load failure's fixed code.
              (failure) =>
                answerSessionApiFailure("customerApi.getDataExport")(
                  Effect.fail(failure)
                )
            ),
            Effect.map(answerFileDownload("application/zip"))
          )
        )
        // Every deletion outcome is a result the client words, as the
        // account page's action returns it.
        .handle("requestDeletion", () =>
          requestAccountDeletion(currentRequestHeaders).pipe(
            Effect.map((result) => {
              if (result.status !== "deleted") return result;
              const headers = new Headers();
              for (const value of result.setCookies)
                headers.append("set-cookie", value);
              return HttpServerResponse.fromWeb(
                Response.json({ status: "deleted" }, { headers })
              );
            }),
            Effect.provide(
              Layer.mergeAll(authentication, services.accountDeletion)
            )
          )
        )
    );
  })
);

/** A passkey as the contract carries it, without unknown fields. */
const answerPasskey = ({
  name,
  provider,
  ...passkey
}: AccountPasskeyRecord): AccountPasskey => ({
  ...passkey,
  ...(name !== undefined && { name }),
  ...(provider !== undefined && { provider }),
});

/** An assistant connection as the contract carries it, without unknown fields. */
const answerAgentConnection = ({
  name,
  host,
  ...connection
}: AgentConnectionRecord): CustomerAgentConnection => ({
  ...connection,
  ...(name !== undefined && { name }),
  ...(host !== undefined && { host }),
});

/**
 * A marketing preferences failure as the account failure behind it, when the
 * signed-in account couldn't be resolved, so an account without a usable
 * Dotypos profile is told so instead of unavailable.
 */
const failWithMarketingAccountFailure = <A, E, R>(
  effect: Effect.Effect<A, E, R>
) =>
  Effect.mapError(effect, (failure) =>
    failure instanceof MarketingPreferencesMutationError
      ? (failure.account ?? failure)
      : failure
  );

/**
 * The signed-in account's marketing consent. The API presents no e-mail-link
 * credentials, so a link state can't arise, and the account-scoped read fails
 * rather than answer the unavailable state; each would answer unavailable.
 */
const answerMarketingPreferences = (state: MarketingPreferencesState) =>
  Match.value(state).pipe(
    Match.when(
      { status: Match.is("absent", "active", "withdrawn") },
      ({ status, context }) => Effect.succeed({ status, context })
    ),
    Match.orElse(({ status }) =>
      answerUnavailable("customerApi.getMarketingPreferences", { status })
    )
  );

type MarketingPreferencesSave = Effect.Success<
  ReturnType<MarketingPreferences["Service"]["save"]>
>;

/**
 * A saved choice, or a consent that changed since the client read it. The
 * link-only rejections can't arise without e-mail-link credentials, so they
 * are unavailable.
 */
const answerMarketingPreferencesSave = (save: MarketingPreferencesSave) =>
  Match.value(save).pipe(
    Match.when({ status: "saved" }, () => Effect.void),
    Match.when({ status: "rejected", reason: "stale-context" }, () =>
      Effect.fail(
        new CustomerMarketingPreferencesRejected({ reason: "stale-context" })
      )
    ),
    Match.when({ status: "rejected" }, ({ reason }) =>
      answerUnavailable("customerApi.saveMarketingPreferences", { reason })
    ),
    Match.exhaustive
  );

/**
 * The account's analytics decision the app takes, dated at its instant
 * truncated to the millisecond, so the app's copy never outranks the
 * decision it copies and syncing it back appends nothing.
 */
const answerAnalyticsConsentSync = (
  decision: Option.Option<AccountAnalyticsDecisionForDevice>
): CustomerAnalyticsConsentSync =>
  Option.match(decision, {
    onNone: () => ({ kind: "unchanged" }),
    onSome: ({ decision, decidedAt }) => ({
      kind: decision,
      decidedAt: temporalInstantToIsoString(decidedAt),
    }),
  });

/**
 * Why an analytics consent operation found no signed-in account although
 * the session middleware read one: the session ended since, or the
 * account's deletion is pending, which reading the session again tells
 * apart.
 */
const signedOutAnalyticsAccount = Effect.flatMap(
  CurrentCustomerAccount,
  (current) => current.requireActive
).pipe(
  Effect.andThen(
    Effect.fail(new CustomerAccountAccessError({ reason: "unauthenticated" }))
  )
);

type LoadedAccountState = Effect.Success<
  ReturnType<typeof makeAccountStateLoaders>["loadAccountState"]
>;

/**
 * The signed-in account state the contract carries. The account state reads
 * the session again, so a session that ended since the middleware read it
 * asks to sign in again, and one that can't be read is unavailable.
 */
const answerAccountState = (state: LoadedAccountState) =>
  Effect.flatMap(CurrentCustomerSession, (session) =>
    Match.value(state).pipe(
      Match.discriminatorsExhaustive("kind")({
        unavailable: () => Effect.fail(new CustomerServiceUnavailable()),
        unauthenticated: () => Effect.fail(new CustomerSessionRequired()),
        "authenticated-unavailable": (state) => signedIn(session, state),
        "completion-required": (state) => signedIn(session, state),
        // The contract omits an absent overview rather than sending null.
        linked: ({ referrals, ...state }) =>
          Effect.flatMap(AccountRoleGrants, (roles) =>
            roles
              .has({ accountId: session.accountId, role: "administrator" })
              .pipe(
                // A grant lookup failure hides the staff link without breaking a customer's account.
                Effect.orElseSucceed(() => false),
                Effect.flatMap((available) =>
                  signedIn(session, {
                    ...state,
                    ...(referrals && { referrals }),
                  }).pipe(
                    Effect.map((account) =>
                      available
                        ? { ...account, administrationAvailable: true as const }
                        : account
                    )
                  )
                )
              )
          ),
        "support-required": (state) => signedIn(session, state),
        "review-account": (state) => signedIn(session, state),
        "deletion-pending": (state) => signedIn(session, state),
      })
    )
  );

type SignedInAccountState = Exclude<
  LoadedAccountState,
  { readonly kind: "unavailable" | "unauthenticated" }
>;

/**
 * A signed-in state as the contract carries it. Passkeys are keyed by the
 * session's account, the one the state was read for, and an account without
 * a saved locale says so with null.
 */
const signedIn = (
  session: CustomerSession,
  { passkeys, localePreference, ...state }: SignedInAccountState
) =>
  Effect.succeed<CustomerAccountState>({
    ...state,
    locale: localePreference ?? null,
    ...(passkeys && {
      passkeys: { accountId: session.accountId, passkeys: passkeys.passkeys },
    }),
  });
