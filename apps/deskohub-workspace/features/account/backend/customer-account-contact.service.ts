import { CustomerAccountContactService as Capability } from "@deskohub/workspace-backend/features/account/backend/customer-account-contact.service";
import { Layer } from "effect";
import { CustomerAuthentication } from "./customer-authentication.service";

export type { CurrentLinkedAccount } from "@deskohub/workspace-backend/features/account/backend/customer-account-contact.service";

export class CustomerAccountContactService extends Capability {
  /** The service reading the browser session. */
  static Live = this.ForProvidedAuthentication.pipe(
    Layer.provide(CustomerAuthentication.Default)
  );
}
