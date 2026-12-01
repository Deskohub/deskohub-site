import { CurrentCustomerAccount as Capability } from "@deskohub/workspace-backend/features/account/backend/current-customer-account";
import { Layer } from "effect";
import { CustomerAuthentication } from "./customer-authentication.service";

export {
  type CustomerAccountStanding,
  requireVerifiedIdentity,
} from "@deskohub/workspace-backend/features/account/backend/current-customer-account";

export class CurrentCustomerAccount extends Capability {
  /** The standing reading the browser session. */
  static Live = this.ForProvidedAuthentication.pipe(
    Layer.provide(CustomerAuthentication.Default)
  );
}
