import { AccountPageRpcs } from "@deskohub/workspace-rpc";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { onPreviewCustomerApi } from "../../shared/preview-external-providers";
import { readAccountPage } from "./account-page-read";
import { orAccountAccessRefused } from "./account-rpc-handlers";

// Account loading can link the session's account or retry a referral.
// Only the website that initiated this request can revalidate its own tags.
export const AccountPageRpcHandlers = AccountPageRpcs.toLayer(
  AccountPageRpcs.of({
    "Account.page": (request) =>
      onPreviewCustomerApi(
        collectCacheInvalidation(readAccountPage(request))
      ).pipe(orAccountAccessRefused),
  })
);
