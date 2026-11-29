import {
  ReferralService as BackendReferralService,
  ReferralRelease,
} from "@deskohub/workspace-backend/features/referrals/referral.service";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { CustomerAccountLinkRepository } from "@/features/account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "@/features/account/backend/customer-account-sections";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import {
  getReferralInvitationLabel,
  getReferralReferrerLabel,
} from "./referral-benefits";
import { ReferralReleaseGate } from "./referral-release-gate";

export type { IReferralService } from "@deskohub/workspace-backend/features/referrals/referral.service";

export class ReferralService extends BackendReferralService {
  static Default = BackendReferralService.withLabels({
    invitation: getReferralInvitationLabel,
    referrer: getReferralReferrerLabel,
  }).pipe(
    Layer.provide(
      Layer.effect(
        ReferralRelease,
        Effect.map(ReferralReleaseGate, (gate) => gate.isOpen)
      )
    )
  );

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
