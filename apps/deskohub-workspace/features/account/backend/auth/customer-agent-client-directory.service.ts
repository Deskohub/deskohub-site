import { CustomerAgentClientDirectory as Capability } from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-client-directory.service";
import { Effect, Layer } from "effect";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";

export type { CustomerAgentClientAuthority } from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-client-directory.service";

export class CustomerAgentClientDirectory extends Capability {
  /**
   * Reads clients for the server itself, without a customer session, for
   * requests that carry only an agent's access token.
   */
  static Server = Layer.unwrap(
    Effect.promise(async () => {
      const { auth, customerMcpResource } = await import(
        "@/features/account/server/auth.server"
      );
      return Capability.fromAuthority({
        findPublicClient: (clientId) =>
          auth.api.findCustomerAgentClient({
            body: { clientId },
            // Direct calls resolve the dynamic base URL from a host; the MCP
            // resource's host is trusted on every deployment.
            headers: new Headers({ host: new URL(customerMcpResource).host }),
          }),
      });
    })
  );

  /** Reads clients for the signed-in customer of the current request. */
  static Default = Layer.unwrap(
    Effect.promise(async () => {
      const { auth } = await import("@/features/account/server/auth.server");
      return Capability.fromRequestHeaders(
        currentRequestHeaders,
        (requestHeaders) => ({
          findPublicClient: (clientId) =>
            auth.api.getOAuthClientPublic({
              query: { client_id: clientId },
              headers: requestHeaders,
            }),
        })
      );
    })
  );
}
