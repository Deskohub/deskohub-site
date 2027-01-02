import { AccountPageRpcs } from "@deskohub/workspace-rpc";
import { Layer } from "effect";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { readAccountPage } from "./account-page-read";
import { orAccountAccessRefused } from "./account-rpc-handlers";
import { readAgentConsent } from "./agent-consent-read";
import { readAgentSession } from "./agent-session-read";
import { accountPageHost } from "./profile-host";
import { readCallerReservationCheckoutAccount } from "./reservation-checkout-account";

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
  })
).pipe(Layer.merge(accountPageHost));
