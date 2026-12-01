import { CustomerAgentConnections as Capability } from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-connections.service";
import { Layer } from "effect";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { CustomerAgentClientDirectory } from "./customer-agent-client-directory.service";

export type { CustomerAgentConsentAuthority } from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-connections.service";

export class CustomerAgentConnections extends Capability {
  /** The assistants Better Auth lists for the current request's customer. */
  static Default = Capability.fromRequest({
    requestHeaders: currentRequestHeaders,
    listConsents: async (headers) => {
      const { auth } = await import("@/features/account/server/auth.server");
      return auth.api.getOAuthConsents({ headers });
    },
  }).pipe(Layer.provide(CustomerAgentClientDirectory.Default));
}
