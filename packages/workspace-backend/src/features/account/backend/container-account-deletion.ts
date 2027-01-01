import type { CloudinaryService } from "@deskohub/cloudinary/runtime";
import type { DotyposService } from "@deskohub/dotypos";
import type { NexiService } from "@deskohub/nexi";
import { Effect, Layer } from "effect";
import { WorkspaceNexiLayer } from "../../../shared/backend/config/nexi.config";
import { WorkspaceCloudinaryFromConfig } from "../../../shared/cloudinary";
import { ContainerDotypos } from "../../../shared/container-dotypos";
import { SealedStateKeys } from "../../../shared/sealed-state-keys.service";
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
  ContainerCustomerAvatarSettings,
  CustomerAvatarAssets,
} from "./customer-avatar-assets";
import { CustomerDotyposAdapter } from "./customer-dotypos-adapter.service";
import {
  type AccountDeletionHost,
  PreviewUnavailableNexi,
  verifyAccountDeletionHost,
} from "./preview-account-deletion";
import { SavedCardService } from "./saved-card/saved-card.service";
import { SavedCardContractRepository } from "./saved-card/saved-card-contract.repository";

// Better Auth's beforeDelete already identified the account, so the section
// rechecks only that it is present and reads no session.
const containerAccountSections = CustomerAccountSections.Default.pipe(
  Layer.provide(CustomerAuthentication.NoSession)
);

const buildContainerAccountDeletion = <E, R>(
  providers: Layer.Layer<CloudinaryService | DotyposService | NexiService, E, R>
) =>
  CustomerAccountDeletionService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CustomerAccountRepository.Default,
        CustomerDotyposAdapter.Default,
        CustomerAvatarAssets.Default.pipe(
          Layer.provide(ContainerCustomerAvatarSettings)
        ),
        ReviewAccounts.Default,
        AnalyticsPersonAnonymisation.RequestedFromWebsite,
        containerAccountSections,
        SavedCardService.Default.pipe(
          Layer.provide(
            Layer.merge(
              containerAccountSections,
              SavedCardContractRepository.Default
            )
          )
        ),
        ReservationInvitees.OverDatabaseAndKeys.pipe(
          Layer.provide(ReservationInviteeEmailKeys.OverSealedStateKeys),
          Layer.provide(SealedStateKeys.Default)
        )
      )
    ),
    Layer.provideMerge(CustomerAccountLinkRepository.Default),
    Layer.provide(providers)
  );

const deletionForHost = <E, R>(
  providersFor: (
    host: AccountDeletionHost
  ) => Layer.Layer<CloudinaryService | DotyposService | NexiService, E, R>
) =>
  Layer.unwrap(
    Effect.map(verifyAccountDeletionHost, (host) => {
      const deletion = buildContainerAccountDeletion(providersFor(host));
      return host.kind === "ordinary"
        ? deletion
        : deletion.pipe(Layer.provide(host.configuration));
    })
  );

/**
 * Provider-first account deletion on `providers`, the media, point-of-sale,
 * and payment providers, and on the database and advisory lock the caller
 * provides. Marked preview installations are validated before providers or
 * deletion services are built.
 */
export const makeContainerAccountDeletion = <E, R>(
  providers: Layer.Layer<CloudinaryService | DotyposService | NexiService, E, R>
) => deletionForHost(() => providers);

/**
 * Provider-first account deletion with the container's providers. Built per
 * deletion, so a provider that isn't configured fails that deletion
 * retryably instead of the container's authentication.
 *
 * Ordinary hosts require real Cloudinary, Dotypos, and Nexi providers. A
 * verified installed preview API keeps `WorkspaceCloudinaryFromConfig` and
 * `ContainerDotypos` under its explicit host configuration and binds Nexi to
 * `PreviewUnavailableNexi` so zero-card deletions run without Nexi config
 * while saved-card or renewal operations requiring Nexi fail retryably.
 */
export const containerAccountDeletion = deletionForHost((host) =>
  Layer.mergeAll(
    WorkspaceCloudinaryFromConfig,
    ContainerDotypos,
    host.kind === "ordinary" ? WorkspaceNexiLayer : PreviewUnavailableNexi
  )
);
