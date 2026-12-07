import {
  CustomerAccountDeletionEndpoint as Endpoint,
  makeCustomerAccountDeletionEndpoint,
} from "@deskohub/workspace-backend/features/account/auth/delete-account-endpoint";

export type { CustomerAccountDeletionEndpointResult } from "@deskohub/workspace-backend/features/account/auth/delete-account-endpoint";

/** The website's deletion endpoint over its own Better Auth server. */
export class CustomerAccountDeletionEndpoint extends Endpoint {
  /** Loads the Better Auth server on first use, like the session reads. */
  static Default = makeCustomerAccountDeletionEndpoint(
    async (requestHeaders) => {
      const { auth } = await import("@/features/account/server/auth.server");
      const { headers } = await auth.api.deleteUser({
        body: {},
        headers: requestHeaders,
        returnHeaders: true,
      });
      return headers;
    }
  );
}
