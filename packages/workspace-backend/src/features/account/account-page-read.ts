import { referralAccountOverview } from "@deskohub/workspace-domain/features/referrals/account-overview";
import { allowlistCallerCookies, Caller } from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import {
  CurrentWorkspaceRequestHeaders,
  withAnonymousVisitor,
} from "../../shared/backend/workspace-request-context";
import { ContainerAvailabilityInventory } from "../../shared/container-availability-inventory";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { workspaceCallbackOriginConfig } from "../../shared/deployment/workspace-url.config";
import { catchRecoverableCause } from "../../shared/recoverable-cause";
import { WorkspaceCheckoutNetworkDetailsService } from "../checkout/backend/fulfillment/network-details.service";
import { checkoutAccountAuthentication } from "../checkout/checkout-discount-runtime";
import { containerAccountStateServices } from "../customer-api/customer-account-container-layers";
import {
  type CustomerContainerServices,
  customerContainerServices,
} from "../customer-api/customer-container-services";
import { StandaloneFeatureFlagSourcesLayer } from "../feature-flags/backend/standalone-feature-flag-sources";
import { ReferralReleaseGate } from "../referrals/referral-release-gate";
import { ReferralReleaseGateForRun } from "../referrals/referral-release-gate-run";
import { ReservationOnSite } from "../reservation/backend/reservation-on-site-details";
import { ReservationRecords } from "../reservation/backend/reservation-records";
import { ReservationWithdrawalAvailability } from "../reservation/backend/reservation-withdrawals";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReviewSandbox } from "../review-accounts/backend/review-sandbox.service";
import { WithdrawalReleaseGate } from "../withdrawal/backend/withdrawal-release-gate";
import { WithdrawalReleaseGateForRun } from "../withdrawal/backend/withdrawal-release-gate-run";
import { decideReleaseForCaller } from "./auth/caller-release";
import { ContainerAccountReaders } from "./auth/container-auth";
import {
  AccountAvatarReleaseGate,
  PasskeyReleaseGate,
} from "./backend/account-release-gates";
import {
  AccountAvatarReleaseGateForRun,
  PasskeyReleaseGateForRun,
} from "./backend/account-release-gates-run";
import { makeAccountStateLoaders } from "./backend/account-state";
import {
  accountStateCapabilitiesForRun,
  unavailableUntilUsed,
} from "./backend/account-state-capabilities";
import { accountReferralSummary } from "./backend/current-referral-summary";
import { CustomerAccountLinkRepository } from "./backend/customer-account-link.repository";
import {
  CustomerReservationHistoryService,
  ReviewSandboxHistory,
} from "./backend/customer-reservation-history.service";
import { ReservationAuthorDirectory } from "./backend/reservation-author-directory.service";

/** The page never fails, so a switch that can't be decided counts as off. */
const closedWhenUndecided = catchRecoverableCause(() => Effect.succeed(false));

/** The page's release switches, decided together for the caller. */
const accountPageReleases = decideReleaseForCaller(
  Effect.all({
    avatars: closedWhenUndecided(AccountAvatarReleaseGate.isOpen),
    passkeys: closedWhenUndecided(PasskeyReleaseGate.isOpen),
    referrals: closedWhenUndecided(ReferralReleaseGate.isOpen),
    withdrawal: closedWhenUndecided(WithdrawalReleaseGate.isOpen),
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        AccountAvatarReleaseGateForRun,
        PasskeyReleaseGateForRun,
        ReferralReleaseGateForRun,
        WithdrawalReleaseGateForRun
      ).pipe(Layer.provide(StandaloneFeatureFlagSourcesLayer))
    )
  )
);

/**
 * The reservation history the page shows: withdrawal entry points while they
 * are released, and the table and Wi-Fi of confirmed bookings. It resolves
 * no door codes, which only `CustomerReservationHistoryWithAccessService`
 * does.
 */
const accountPageHistory = (
  container: Layer.Layer<CustomerContainerServices>,
  withdrawalReleased: boolean
) =>
  CustomerReservationHistoryService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        ReservationRecords.Provider,
        CustomerAccountLinkRepository.Default,
        ReservationAuthorDirectory.Default,
        ReviewSandboxHistory.FromSandbox.pipe(
          Layer.provide(ReviewSandbox.Default)
        ),
        ReservationWithdrawalAvailability.ForProvidedGate.pipe(
          Layer.provide(WithdrawalReleaseGate.fromDecision(withdrawalReleased))
        ),
        ReservationOnSite.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              ContainerAvailabilityInventory,
              WorkspaceCheckoutNetworkDetailsService.Default,
              WorkspaceReservationRepository.Default
            )
          )
        )
      )
    ),
    Layer.provide(ContainerDotypos),
    Layer.provide(container),
    unavailableUntilUsed(CustomerReservationHistoryService, (failure) => ({
      load: () => failure,
    }))
  );

const { loadAccountStateWithHistory } = makeAccountStateLoaders({
  // A browser page uploads through the avatar RPCs, which only sign the
  // upload: no photo bytes pass through the API.
  avatarUploadsDirectly: Effect.succeed(true),
  referralOverview: (account) =>
    Effect.zipWith(
      accountReferralSummary(account),
      workspaceCallbackOriginConfig,
      referralAccountOverview
    ),
});

/**
 * Without Better Auth no session can be read either, so no signed-in state
 * reaches these.
 */
const unconfiguredReaders: NonNullable<ContainerAccountReaders["Service"]> =
  Layer.effectContext(
    Effect.die(new Error("Better Auth isn't configured in the API"))
  );

/**
 * The account page state of the RPC caller, with the reservation history it
 * shows, read over the API's own database, lock and providers. It never
 * fails, and keeps the account state's deliberate writes
 * (`makeAccountStateLoaders`), whose cache invalidations the caller collects.
 *
 * `referralCode` is the code the website remembers, as its cookie holds it.
 * It names no account: the session comes from the caller's cookie alone.
 */
export const readAccountPage = Effect.fn("account.readAccountPage")(function* ({
  referralCode,
}: {
  readonly referralCode?: string;
}) {
  const caller = yield* Caller;
  const container = yield* customerContainerServices;
  const readers = (yield* ContainerAccountReaders) ?? unconfiguredReaders;
  const releases = yield* accountPageReleases;

  const authentication = checkoutAccountAuthentication.pipe(
    Layer.provide(Layer.succeed(Caller, caller))
  );
  const capabilities = Layer.merge(
    accountStateCapabilitiesForRun(
      { referralCode },
      {
        ...containerAccountStateServices(container, authentication),
        authentication,
        passkeys: readers,
        assistants: readers,
      },
      {
        avatarRelease: AccountAvatarReleaseGate.fromDecision(releases.avatars),
        passkeyRelease: PasskeyReleaseGate.fromDecision(releases.passkeys),
        referralRelease: ReferralReleaseGate.fromDecision(releases.referrals),
      }
    ),
    accountPageHistory(container, releases.withdrawal)
  );
  // Better Auth's readers need the session cookie and no other header.
  const cookie = allowlistCallerCookies(caller.cookie, "customer");

  return yield* loadAccountStateWithHistory.pipe(
    // Never reuse a service that another caller's request built.
    Effect.provide(capabilities, { local: true }),
    Effect.provideService(
      CurrentWorkspaceRequestHeaders,
      new Headers(cookie === undefined ? {} : { cookie })
    ),
    // The visitor is known to the release decision only.
    withAnonymousVisitor
  );
});
