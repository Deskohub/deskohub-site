import { CustomerAccountSections as Capability } from "@deskohub/workspace-backend/features/account/backend/customer-account-sections";
import { Layer } from "effect";
import { CustomerAuthentication } from "./customer-authentication.service";

export { HeldCustomerAccount } from "@deskohub/workspace-backend/features/account/backend/customer-account-sections";

export class CustomerAccountSections extends Capability {
  /** The sections reading the browser session. */
  static Live = this.ForProvidedAuthentication.pipe(
    Layer.provide(CustomerAuthentication.Default)
  );
}
