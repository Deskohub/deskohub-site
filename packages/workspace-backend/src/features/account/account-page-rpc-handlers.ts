import { AccountPageRpcs } from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { checkoutAccountAuthentication } from "../checkout/checkout-discount-runtime";
import {
  ContainerCurrentAccount,
  ContainerCustomerProfile,
} from "../customer-api/container-customer-account";
import { readAccountPage } from "./account-page-read";
import { orAccountAccessRefused } from "./account-rpc-handlers";
import { readAgentConsent } from "./agent-consent-read";
import { readAgentSession } from "./agent-session-read";
import { readStoredCustomerProfile } from "./backend/stored-customer-profile";
import { customerApiHost } from "./customer-api-host";
import { readCallerReservationCheckoutAccount } from "./reservation-checkout-account";

const storedProfileDependencies = Layer.merge(
  ContainerCurrentAccount,
  ContainerCustomerProfile
).pipe(Layer.provide(checkoutAccountAuthentication));

// Account loading can link the session's account or retry a referral.
// Only the website that initiated this request can revalidate its own tags.
export const AccountPageRpcHandlers = AccountPageRpcs.toLayer(
  AccountPageRpcs.of({
    "Account.page": (request) =>
      collectCacheInvalidation(readAccountPage(request)).pipe(
        orAccountAccessRefused
      ),
    "Account.reservationCheckout": ({ kind }) =>
      collectCacheInvalidation(readCallerReservationCheckoutAccount(kind)).pipe(
        orAccountAccessRefused
      ),
    "Account.agentSession": () => readAgentSession.pipe(orAccountAccessRefused),
    "Account.agentConsent": (request) =>
      readAgentConsent(request).pipe(orAccountAccessRefused),
    "Account.storedProfile": () =>
      readStoredCustomerProfile.pipe(
        Effect.map((profile) => ({ profile })),
        Effect.provide(storedProfileDependencies),
        orAccountAccessRefused
      ),
  })
).pipe(Layer.merge(customerApiHost));
