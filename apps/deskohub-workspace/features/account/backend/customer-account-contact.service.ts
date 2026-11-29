import { CustomerAccountContactService as Capability } from "@deskohub/workspace-backend/features/account/backend/customer-account-contact.service";
import { Layer } from "effect";
import { CurrentCustomerAccount } from "./current-customer-account";
import { CustomerAuthentication } from "./customer-authentication.service";
import { CustomerProfileService } from "./customer-profile.service";

export {
  type CurrentLinkedAccount,
  readStoredBookingContact,
} from "@deskohub/workspace-backend/features/account/backend/customer-account-contact.service";

export class CustomerAccountContactService extends Capability {
  /**
   * The service reading the customer through the `CustomerAuthentication`
   * the caller provides, over the same standing and profile service those
   * services build.
   */
  static ForProvidedAuthentication = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CurrentCustomerAccount.ForProvidedAuthentication,
        CustomerProfileService.ForProvidedAuthentication
      )
    )
  );

  /** The service reading the browser session. */
  static Live = this.ForProvidedAuthentication.pipe(
    Layer.provide(CustomerAuthentication.Default)
  );
}
