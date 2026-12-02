import { type Context, Effect, Layer } from "effect";
import {
  canRecoverFrom,
  failuresAsDefects,
} from "../../../shared/recoverable-cause";
import { ReferralService } from "../../referrals/referral.service";
import type { ReferralReleaseGate } from "../../referrals/referral-release-gate";
import { RememberedReferral } from "../../referrals/remembered-referral.service";
import { ReferralSignupIntentRepository } from "../../referrals/signup-intent.repository";
import { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";
import {
  AccountAvatarReleaseGate,
  PasskeyReleaseGate,
} from "./account-release-gates";
import { CustomerAgentConnections } from "./auth/customer-agent-connections.service";
import { CustomerPasskeys } from "./auth/customer-passkeys.service";
import { CurrentCustomerAccount } from "./current-customer-account";
import type { CustomerAuthentication } from "./customer-authentication.service";
import { CustomerAvatarService } from "./customer-avatar.service";
import { CustomerProfileService } from "./customer-profile.service";

/** Everything the account state reads while it loads. */
export type AccountStateCapabilities =
  | CurrentCustomerAccount
  | CustomerProfileService
  | CustomerAvatarService
  | CustomerPasskeys
  | CustomerAgentConnections
  | ReferralService
  | ReferralSignupIntentRepository
  | ReferralReleaseGate
  | RememberedReferral
  | PasskeyReleaseGate
  | AccountAvatarReleaseGate;

/**
 * The layers the account state's capabilities come from. Each may fail to
 * build as the host's live layer can: on Dotypos or Cloudinary
 * configuration, or while loading a server module. `AvatarError` and
 * `ReferralError` are the host's avatar and referral build failures, and
 * `ProfileError` how its profile's point-of-sale provider can fail to build.
 */
export type AccountStateLayers<
  AvatarError = never,
  ReferralError = never,
  ProfileError = never,
> = {
  readonly authentication: Layer.Layer<CustomerAuthentication>;
  /** The standing, reading the session through `authentication`. */
  readonly currentAccount: Layer.Layer<
    CurrentCustomerAccount,
    Layer.Error<typeof CurrentCustomerAccount.ForProvidedAuthentication>,
    CustomerAuthentication
  >;
  /** The profile service, its sections reading the session through `authentication`. */
  readonly profile: Layer.Layer<
    CustomerProfileService,
    | Layer.Error<typeof CustomerProfileService.ForProvidedAuthentication>
    | ProfileError,
    CustomerAuthentication
  >;
  readonly avatar: Layer.Layer<CustomerAvatarService, AvatarError>;
  readonly passkeys: Layer.Layer<CustomerPasskeys>;
  readonly assistants: Layer.Layer<CustomerAgentConnections>;
  /** The review marker the standing reads when its links can't be built. */
  readonly reviewAccounts: Layer.Layer<ReviewAccounts>;
  readonly referrals: Layer.Layer<
    ReferralService,
    ReferralError,
    ReferralReleaseGate
  >;
  readonly signupIntents: Layer.Layer<ReferralSignupIntentRepository>;
  readonly referralRelease: Layer.Layer<ReferralReleaseGate>;
  readonly rememberedReferral: Layer.Layer<
    RememberedReferral,
    Layer.Error<typeof CurrentCustomerAccount.ForProvidedAuthentication>,
    ReferralService | ReferralReleaseGate
  >;
  readonly passkeyRelease: Layer.Layer<PasskeyReleaseGate>;
  readonly avatarRelease: Layer.Layer<AccountAvatarReleaseGate>;
};

/**
 * The layers of the account services every edge reads through, independent
 * of how the request decides its release gates or remembers a referral code.
 */
export type AccountServiceLayers<
  AvatarError = never,
  ReferralError = never,
  ProfileError = never,
> = Omit<
  AccountStateLayers<AvatarError, ReferralError, ProfileError>,
  "referralRelease" | "rememberedReferral" | "passkeyRelease" | "avatarRelease"
>;

/** The account release gates, which each edge decides its own way. */
export type AccountReleaseLayers = Pick<
  AccountStateLayers,
  "referralRelease" | "passkeyRelease" | "avatarRelease"
>;

/**
 * The account state's capabilities for one request served outside Next.js,
 * such as the customer HTTP API: release gates decided once per build,
 * without React `cache` or a nested runner, and the referral code the client
 * sent, which this request never writes. Build it once per request, inside
 * the request's Workspace request context.
 */
export const accountStateCapabilitiesForRun = <
  AvatarError,
  ReferralError,
  ProfileError,
>(
  request: {
    /** The referral code the client remembers, as it sent it. */
    readonly referralCode: string | undefined;
  },
  services: AccountServiceLayers<AvatarError, ReferralError, ProfileError>,
  releases: AccountReleaseLayers
): Layer.Layer<AccountStateCapabilities> =>
  accountStateCapabilities({
    ...services,
    ...releases,
    // The session's standing, for the remembered referral's order bookers.
    rememberedReferral: RememberedReferral.fromClient(
      request.referralCode
    ).pipe(
      Layer.provide(
        services.currentAccount.pipe(Layer.provide(services.authentication))
      )
    ),
  });

/**
 * The account state's capabilities, built once at the caller's edge. A
 * capability whose layer fails to build is replaced by one whose every
 * operation dies with that failure, so only the sections that use it
 * degrade, through their own recovery, and a section the load skips is
 * unaffected. The authentication that every state needs stays as it is:
 * when the standing's link capabilities can't be built, the standing still
 * reads the session and review marker and reports its links unavailable.
 */
export const accountStateCapabilities = <
  AvatarError,
  ReferralError,
  ProfileError,
>(
  layers: AccountStateLayers<AvatarError, ReferralError, ProfileError>
): Layer.Layer<AccountStateCapabilities> => {
  const referrals = layers.referrals.pipe(
    unavailableUntilUsed(ReferralService, (failure) => ({
      getAccountSummary: () => failure,
      acceptReferral: () => failure,
      lookupCodeKind: () => failure,
      findAvailableCode: () => failure,
      evaluateCheckoutReferral: () => failure,
      hasSettledReferral: () => failure,
      resolveInvitationCandidate: () => failure,
      resolveReferrerCandidate: () => failure,
    }))
  );
  const reviewAccounts = layers.reviewAccounts.pipe(
    unavailableUntilUsed(ReviewAccounts, (failure) => ({
      isReviewAccount: () => failure,
      register: () => failure,
    }))
  );
  return Layer.mergeAll(
    layers.currentAccount.pipe(
      Layer.catchCause((cause) =>
        Layer.unwrap(
          Effect.map(canRecoverFrom(cause), (recoverable) =>
            recoverable
              ? CurrentCustomerAccount.LinksUnavailable.pipe(
                  Layer.provide(reviewAccounts)
                )
              : Layer.effect(
                  CurrentCustomerAccount,
                  Effect.failCause(failuresAsDefects(cause))
                )
          )
        )
      ),
      Layer.provide(layers.authentication)
    ),
    layers.profile.pipe(
      Layer.provide(layers.authentication),
      unavailableUntilUsed(CustomerProfileService, (failure) => ({
        load: () => failure,
        update: () => failure,
        create: () => failure,
      }))
    ),
    layers.avatar.pipe(
      unavailableUntilUsed(CustomerAvatarService, (failure) => ({
        upload: () => failure,
        remove: () => failure,
        destroy: () => failure,
        lookup: () => failure,
      }))
    ),
    layers.passkeys.pipe(
      unavailableUntilUsed(CustomerPasskeys, (failure) => ({
        list: failure,
      }))
    ),
    layers.assistants.pipe(
      unavailableUntilUsed(CustomerAgentConnections, (failure) => ({
        list: failure,
      }))
    ),
    referrals,
    layers.signupIntents.pipe(
      unavailableUntilUsed(ReferralSignupIntentRepository, (failure) => ({
        find: () => failure,
        findCodeTarget: () => failure,
        findAttributedCode: () => failure,
        settle: () => failure,
        acknowledge: () => failure,
      }))
    ),
    // Over the same referral capability, so its build failure surfaces
    // where the remembered code is checked.
    layers.rememberedReferral.pipe(
      Layer.provide(referrals),
      unavailableUntilUsed(RememberedReferral, (failure) => ({
        code: failure,
        forBooking: () => failure,
        remember: () => failure,
        forgetIfSettled: () => failure,
        isSettled: () => failure,
      }))
    ),
    layers.passkeyRelease.pipe(
      unavailableUntilUsed(PasskeyReleaseGate, (failure) => ({
        isOpen: failure,
        decision: failure,
      }))
    ),
    layers.avatarRelease.pipe(
      unavailableUntilUsed(AccountAvatarReleaseGate, (failure) => ({
        isOpen: failure,
        decision: failure,
      }))
    )
  ).pipe(Layer.provideMerge(layers.referralRelease));
};

/**
 * The build failure each stand-in replays, so a step can replay it before
 * it reads anything else.
 */
const buildFailures = new WeakMap<object, Effect.Effect<never>>();

/**
 * Replays the build failure of the capability `tag` names when its layer
 * couldn't be built, and does nothing otherwise. A step that may finish
 * without using the capability starts with it, so it fails as when it
 * provided that layer itself.
 */
export const replayBuildFailure = <I, S extends object>(
  tag: Context.Key<I, S>
) =>
  Effect.flatMap(tag, (service) => buildFailures.get(service) ?? Effect.void);

/**
 * Provides `tag` from a layer, or, when that layer can't be built, the
 * capability `unavailable` makes from an Effect that replays the build
 * failure, typed failures as defects. The failure then surfaces where the
 * capability is used, as it did when each section provided its own layer,
 * and interruption or Next.js control flow stays what it was.
 */
export const unavailableUntilUsed =
  <I, S extends object>(
    tag: Context.Key<I, S>,
    unavailable: (failure: Effect.Effect<never>) => S
  ) =>
  <E, R>(layer: Layer.Layer<I, E, R>): Layer.Layer<I, never, R> =>
    layer.pipe(
      Layer.catchCause((cause) => {
        const failure = Effect.failCause(failuresAsDefects(cause));
        const standIn = unavailable(failure);
        buildFailures.set(standIn, failure);
        return Layer.succeed(tag, standIn);
      })
    );
