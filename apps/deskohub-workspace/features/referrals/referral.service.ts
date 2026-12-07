import { ReferralService as BackendReferralService } from "@deskohub/workspace-backend/features/referrals/referral.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { CustomerAccountLinkRepository } from "@/features/account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "@/features/account/backend/customer-account-sections";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";

export type { IReferralService } from "@deskohub/workspace-backend/features/referrals/referral.service";

export class ReferralService extends BackendReferralService {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        WorkspaceDatabaseAdvisoryLock.Default,
        WorkspaceDotyposLayer,
        CustomerAccountLinkRepository.Live,
        CustomerAccountSections.ForProvidedAuthentication
      ).pipe(Layer.provideMerge(CustomerAuthentication.Default))
    )
  );
}
