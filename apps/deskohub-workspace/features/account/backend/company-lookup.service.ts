import { CompanyLookupService as Capability } from "@deskohub/workspace-backend/features/account/backend/company-lookup.service";
import { Layer } from "effect";
import { CurrentCustomerAccount } from "./current-customer-account";

export type { CompanyLookupOutcome } from "@deskohub/workspace-backend/features/account/backend/company-lookup.service";

export class CompanyLookupService extends Capability {
  /** The lookup under the browser session's standing. */
  static Live = this.ForCurrentAccount.pipe(
    Layer.provide(CurrentCustomerAccount.Live)
  );
}
