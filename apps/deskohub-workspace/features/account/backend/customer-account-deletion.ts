import { CustomerAccountDeletionService as Deletion } from "@deskohub/workspace-backend/features/account/backend/customer-account-deletion";
import { CustomerAvatarAssets } from "@deskohub/workspace-backend/features/account/backend/customer-avatar-assets";
import { SavedCardService } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card.service";
import { SavedCardContractRepository } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-contract.repository";
import { Layer } from "effect";
import { ReservationInvitees } from "@/features/reservation-invitees/backend/reservation-invitees.service";
import { ReviewAccounts } from "@/features/review-accounts";
import { WorkspaceCloudinaryLayer } from "@/shared/backend/cloudinary";
import { WorkspaceNexiLayer } from "@/shared/backend/config/nexi.config";
import { AnalyticsPersonAnonymisation } from "./analytics-person-anonymisation";
import { CustomerAccountRepository } from "./customer-account.repository";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { CustomerAccountSections } from "./customer-account-sections";
import { CustomerAvatarSettings } from "./customer-avatar.service";
import { CustomerDotyposAdapter } from "./customer-dotypos-adapter.service";

export {
  type CustomerAccountDeletionDependencies,
  expireLinkedDotyposProfile,
} from "@deskohub/workspace-backend/features/account/backend/customer-account-deletion";

/** Provider-first account deletion with the website's own providers. */
export class CustomerAccountDeletionService extends Deletion {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CustomerAccountLinkRepository.Live,
        CustomerAccountRepository.Live,
        CustomerDotyposAdapter.Live,
        CustomerAvatarAssets.Default.pipe(
          Layer.provide(
            Layer.merge(CustomerAvatarSettings.Live, WorkspaceCloudinaryLayer)
          )
        ),
        ReviewAccounts.Live,
        AnalyticsPersonAnonymisation.Live,
        CustomerAccountSections.Live,
        SavedCardService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              WorkspaceNexiLayer,
              SavedCardContractRepository.Live,
              CustomerAccountSections.Live
            )
          )
        ),
        ReservationInvitees.Default
      )
    )
  );
}
