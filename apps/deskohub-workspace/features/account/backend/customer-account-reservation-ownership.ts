import { CustomerAccountReservationOwnership as Ownership } from "@deskohub/workspace-backend/features/account/backend/customer-account-reservation-ownership";
import { Layer } from "effect";
import { CurrentCustomerAccount } from "./current-customer-account";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";

export class CustomerAccountReservationOwnership extends Ownership {
  /**
   * The service reading the customer through the `CustomerAuthentication`
   * the caller provides, over the same standing `CurrentCustomerAccount`
   * builds.
   */
  static ForProvidedAuthentication = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CurrentCustomerAccount.ForProvidedAuthentication,
        CustomerAccountLinkRepository.Live
      )
    )
  );
}
