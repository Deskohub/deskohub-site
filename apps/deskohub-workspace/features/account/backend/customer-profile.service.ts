import { CustomerProfileService as Capability } from "@deskohub/workspace-backend/features/account/backend/customer-profile.service";
import { Layer } from "effect";
import { ReviewAccounts } from "@/features/review-accounts";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { CustomerAccountSections } from "./customer-account-sections";
import { CustomerAuthentication } from "./customer-authentication.service";
import { CustomerDotyposAdapter } from "./customer-dotypos-adapter.service";

export class CustomerProfileService extends Capability {
  /**
   * The service whose sections read the session through the
   * `CustomerAuthentication` the caller provides.
   */
  static ForProvidedAuthentication = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CustomerAccountLinkRepository.Live,
        CustomerAccountSections.ForProvidedAuthentication,
        CustomerDotyposAdapter.Live,
        ReviewAccounts.Live
      )
    )
  );

  /** The service whose sections read the browser session. */
  static Live = this.ForProvidedAuthentication.pipe(
    Layer.provide(CustomerAuthentication.Default)
  );
}
