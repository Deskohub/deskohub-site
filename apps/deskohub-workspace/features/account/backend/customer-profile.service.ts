import { CustomerProfileService as Capability } from "@deskohub/workspace-backend/features/account/backend/customer-profile.service";
import { Layer } from "effect";
import { CustomerAuthentication } from "./customer-authentication.service";

export class CustomerProfileService extends Capability {
  /** The service whose sections read the browser session. */
  static Live = this.ForProvidedAuthentication.pipe(
    Layer.provide(CustomerAuthentication.Default)
  );
}
