import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { ContainerCloudinary } from "../../../shared/cloudinary";
import { ContainerDotypos } from "../../../shared/container-dotypos";
import { PostHogPersonPrivacyConfig } from "../../../shared/posthog-person-privacy";
import { checkoutPayStateKeys } from "../../checkout/checkout-pay-state-keys";
import { ReservationInviteeEmailKeys } from "../../reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReservationInvitees } from "../../reservation-invitees/backend/reservation-invitees.service";
import { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";
import { AnalyticsPersonAnonymisation } from "./analytics-person-anonymisation";
import { CustomerAccountRepository } from "./customer-account.repository";
import { CustomerAccountDeletionService } from "./customer-account-deletion";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { CustomerAccountSections } from "./customer-account-sections";
import { CustomerAuthentication } from "./customer-authentication.service";
import {
  CustomerAvatarAssets,
  CustomerAvatarSettings,
} from "./customer-avatar-assets";
import { CustomerDotyposAdapter } from "./customer-dotypos-adapter.service";

/**
 * The PostHog person deletion runs detached from the deleting request: the
 * container outlives the response, as `after` keeps a Vercel function alive.
 */
const detachedAnonymisation = AnalyticsPersonAnonymisation.make(
  (operation, work) =>
    Effect.forkDetach(work.pipe(Effect.withSpan(operation))).pipe(Effect.asVoid)
);

/**
 * Better Auth's beforeDelete already identified the account, so the section
 * rechecks only that it is present and reads no session.
 */
const noSession = Layer.succeed(CustomerAuthentication, {
  currentUser: Effect.succeed(null),
});

/**
 * Provider-first account deletion with the container's providers, on the
 * database and advisory lock the caller provides. Built per deletion, so a
 * provider that isn't configured fails that deletion retryably instead of
 * the container's authentication.
 */
export const containerAccountDeletion =
  CustomerAccountDeletionService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CustomerAccountRepository.Default,
        CustomerDotyposAdapter.Default.pipe(Layer.provide(ContainerDotypos)),
        CustomerAvatarAssets.Default.pipe(
          Layer.provide(
            Layer.merge(CustomerAvatarSettings.Container, ContainerCloudinary)
          )
        ),
        ReviewAccounts.Default,
        detachedAnonymisation.pipe(
          Layer.provide(
            Layer.merge(
              PostHogPersonPrivacyConfig.Container,
              FetchHttpClient.layer
            )
          )
        ),
        CustomerAccountSections.Default.pipe(Layer.provide(noSession)),
        ReservationInvitees.Live.pipe(
          Layer.provide(ReservationInviteeEmailKeys.Live),
          Layer.provide(checkoutPayStateKeys)
        )
      )
    ),
    Layer.provideMerge(CustomerAccountLinkRepository.Default)
  );
