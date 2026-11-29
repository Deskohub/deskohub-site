import "server-only";

import { MarketingPreferences as Capability } from "@deskohub/workspace-backend/features/legal/backend/marketing-preferences.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CurrentCustomerAccount } from "@/features/account";
import { MarketingConsentLedger } from "./marketing-consent-ledger";
import { MarketingManagementService } from "./marketing-management.service";
import { MarketingManagementCookies } from "./marketing-management-cookies.service";

export {
  MarketingPreferencesMutationError,
  type SaveMarketingPreferencesInput,
} from "@deskohub/workspace-backend/features/legal/backend/marketing-preferences.service";

const managementService = MarketingManagementService.Default.pipe(
  Layer.provide(WorkspaceDatabase.Default)
);

export class MarketingPreferences extends Capability {
  static ManagementLive = Capability.Default.pipe(
    Layer.provide(
      Layer.mergeAll(MarketingManagementCookies.Default, managementService)
    )
  );

  /**
   * Marketing preferences for a client that holds no e-mail-link management
   * credentials, such as the native app through the customer HTTP API: read
   * and save always resolve the signed-in account's authority, and fail with
   * why it can't be resolved.
   */
  static AccountScoped = Capability.AccountScopedDefault.pipe(
    Layer.provide(
      Layer.mergeAll(MarketingManagementCookies.none, managementService)
    )
  );

  static Live = this.ManagementLive.pipe(
    Layer.provideMerge(
      Layer.mergeAll(CurrentCustomerAccount.Live, MarketingConsentLedger.Live)
    )
  );
}
