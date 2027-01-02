import { Layer } from "effect";
import { WorkspaceNexiLayer } from "../../shared/backend/config/nexi.config";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountContactService } from "../account/backend/customer-account-contact.service";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountReservationOwnership } from "../account/backend/customer-account-reservation-ownership";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerDotyposAdapter } from "../account/backend/customer-dotypos-adapter.service";
import { CustomerProfileService } from "../account/backend/customer-profile.service";
import { SavedCardService } from "../account/backend/saved-card/saved-card.service";
import { SavedCardContractRepository } from "../account/backend/saved-card/saved-card-contract.repository";

const links = CustomerAccountLinkRepository.Default;
const customerDotypos = CustomerDotyposAdapter.Default.pipe(
  Layer.provide(ContainerDotypos)
);

export const ContainerAccountSections = CustomerAccountSections.Default.pipe(
  Layer.provide(links)
);

/** Peeking at the active account never needs to start Dotypos. */
export const ContainerCurrentAccount = CurrentCustomerAccount.resolvingThrough(
  customerDotypos
).pipe(Layer.provide(Layer.merge(links, ContainerAccountSections)));

export const ContainerCustomerProfile = CustomerProfileService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(links, ContainerAccountSections, customerDotypos)
  )
);

/** The card vault behind the customer API and the website's RPC methods. */
export const ContainerSavedCards = SavedCardService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspaceNexiLayer,
      SavedCardContractRepository.Default,
      ContainerAccountSections
    )
  )
);

export const ContainerAccountContact =
  CustomerAccountContactService.Default.pipe(
    Layer.provide(
      Layer.merge(ContainerCurrentAccount, ContainerCustomerProfile)
    )
  );

export const ContainerReservationOwnership =
  CustomerAccountReservationOwnership.Default.pipe(
    Layer.provide(Layer.merge(ContainerCurrentAccount, links))
  );
