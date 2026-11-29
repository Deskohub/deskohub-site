import { Layer } from "effect";
import { ContainerDotypos } from "../../../shared/container-dotypos";
import { checkoutAccountAuthentication } from "../../checkout/checkout-discount-runtime";
import { CurrentCustomerAccount } from "./current-customer-account";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { CustomerAccountSections } from "./customer-account-sections";
import { CustomerDotyposAdapter } from "./customer-dotypos-adapter.service";

/** The RPC caller's customer account, read through the caller's session. */
export const rpcCurrentCustomerAccount = CurrentCustomerAccount.Default.pipe(
  Layer.provide(CustomerAccountSections.Default),
  Layer.provide(CustomerAccountLinkRepository.Default),
  Layer.provide(CustomerDotyposAdapter.Default),
  Layer.provide(checkoutAccountAuthentication),
  Layer.provide(ContainerDotypos)
);
