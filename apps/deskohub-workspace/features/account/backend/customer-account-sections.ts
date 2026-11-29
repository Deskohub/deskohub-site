export { HeldCustomerAccount } from "@deskohub/workspace-backend/features/account/backend/customer-account-sections";

import { CustomerAccountSections as Capability } from "@deskohub/workspace-backend/features/account/backend/customer-account-sections";
import { Layer } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { CustomerAuthentication } from "./customer-authentication.service";

export class CustomerAccountSections extends Capability {
  static ForProvidedAuthentication = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CustomerAccountLinkRepository.Live,
        WorkspaceDatabaseAdvisoryLock.Default
      )
    )
  );
  static Live = this.ForProvidedAuthentication.pipe(
    Layer.provide(CustomerAuthentication.Default)
  );
}
