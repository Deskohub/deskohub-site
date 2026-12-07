import {
  CustomerAgentAuthorization as Capability,
  type CustomerAgentAuthority,
} from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-authorization.service";
import { Effect } from "effect";

export {
  type CustomerAgentAuthority,
  CustomerAgentAuthorizationError,
  type CustomerAgentCaller,
  type CustomerAgentClientId,
  type CustomerAgentGrant,
  customerAgentClientIdSchema,
  customerAuthenticationForAgent,
  isProviderRejection,
  readAgentAccessToken,
} from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-authorization.service";

export class CustomerAgentAuthorization extends Capability {
  static Default = Capability.fromAuthorityLoader(
    Effect.promise(() => import("@/features/account/server/auth.server")).pipe(
      Effect.map(
        ({ auth, customerMcpResource }): CustomerAgentAuthority => ({
          resource: customerMcpResource,
          validateAccessToken: (token) =>
            auth.api.verifyCustomerAgentAccessToken({
              body: { token },
              // Direct calls resolve the dynamic base URL from a host; the
              // MCP resource's host is trusted on every deployment and needs
              // no request store.
              headers: new Headers({ host: new URL(customerMcpResource).host }),
            }),
          findUser: async (accountId) =>
            (await auth.$context).internalAdapter.findUserById(accountId),
        })
      )
    )
  );
}
