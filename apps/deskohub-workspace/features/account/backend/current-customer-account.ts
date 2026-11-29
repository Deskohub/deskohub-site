import { CurrentCustomerAccount as Capability } from "@deskohub/workspace-backend/features/account/backend/current-customer-account";
import { Layer } from "effect";
import { ReviewAccounts } from "@/features/review-accounts";
import { isRecoverableCause } from "@/shared/backend/workspace-effect";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { CustomerAccountSections } from "./customer-account-sections";
import { CustomerAuthentication } from "./customer-authentication.service";
import { CustomerDotyposAdapter } from "./customer-dotypos-adapter.service";

export {
  type CustomerAccountStanding,
  requireVerifiedIdentity,
} from "@deskohub/workspace-backend/features/account/backend/current-customer-account";

export class CurrentCustomerAccount extends Capability {
  static override Default = Capability.withRecoveryPolicy(isRecoverableCause);
  /**
   * The standing reading the session through the `CustomerAuthentication`
   * the caller provides later, such as a customer API request's.
   */
  static ForProvidedAuthentication = this.resolvingThrough(
    CustomerDotyposAdapter.Live,
    isRecoverableCause
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        ReviewAccounts.Live,
        CustomerAccountLinkRepository.Live,
        CustomerAccountSections.ForProvidedAuthentication
      )
    )
  );

  /** The standing reading the browser session. */
  static Live = this.ForProvidedAuthentication.pipe(
    Layer.provide(CustomerAuthentication.Default)
  );
}
