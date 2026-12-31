import { AccountPageRpcs } from "@deskohub/workspace-rpc";
import { Layer } from "effect";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { readAccountPage } from "./account-page-read";
import { orAccountAccessRefused } from "./account-rpc-handlers";
import { accountPageHost } from "./profile-host";

// Account loading can link the session's account or retry a referral.
// Only the website that initiated this request can revalidate its own tags.
export const AccountPageRpcHandlers = AccountPageRpcs.toLayer(
  AccountPageRpcs.of({
    "Account.page": (request) =>
      collectCacheInvalidation(readAccountPage(request)).pipe(
        orAccountAccessRefused
      ),
  })
).pipe(Layer.merge(accountPageHost));
