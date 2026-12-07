import { makeAdministrationAssistantApiLayer } from "@deskohub/workspace-backend/features/administration-agent-tools/administration-assistant-api";
import { Layer } from "effect";
import { CustomerAgentAuthorization } from "@/features/account/backend/auth/customer-agent-authorization.service";
import { CustomerAgentClientDirectory } from "@/features/account/backend/auth/customer-agent-client-directory.service";
import { provideWorkspaceAdminApiServices } from "@/features/admin-cli/workspace-admin-api.server";
import { AdministratorAgentAuthorization } from "@/features/administrators/backend/administrator-agent-authorization.service";
import { AdministratorAssistantConnections } from "@/features/administrators/backend/administrator-assistant-connections.service";
import { toWorkspaceWebHandler } from "@/shared/backend/workspace-effect";

export { makeAdministrationAssistantApiLayer };

/**
 * Answers an administration API request an administrator's AI assistant
 * makes through its tools, in process. No route serves it.
 */
export const handleAssistantAdministrationRequest = toWorkspaceWebHandler(
  provideWorkspaceAdminApiServices(makeAdministrationAssistantApiLayer()).pipe(
    Layer.provide(
      Layer.mergeAll(
        CustomerAgentAuthorization.Default,
        AdministratorAgentAuthorization.Live,
        CustomerAgentClientDirectory.Server,
        AdministratorAssistantConnections.Live
      )
    )
  )
);
