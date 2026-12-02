import { AdministrationAgentAccess } from "@deskohub/workspace-backend/features/administration-agent-tools/administration-agent-access";
import { AdministrationAgentDocuments } from "@deskohub/workspace-backend/features/administration-agent-tools/administration-agent-documents";
import {
  AdministrationApiClient,
  AdministrationApiTransport,
} from "@deskohub/workspace-backend/features/administration-agent-tools/administration-api-client";
import { Layer } from "effect";
import { AdministratorAgentAuthorization } from "@/features/administrators/backend/administrator-agent-authorization.service";
import { continueMutationsAfterDisconnect } from "@/shared/backend/workspace-http-api-route";
import { handleAssistantAdministrationRequest } from "./administration-assistant-api.server";

/**
 * The services the MCP route serves administration tools with: the access
 * check, the grant check each call runs, the links to documents, and the
 * client of the in-process administration API. Its mutations finish even
 * if the tool call is cancelled after dispatch.
 */
export const AdministrationAgentToolsLive = Layer.mergeAll(
  AdministrationAgentAccess.Default.pipe(
    Layer.provideMerge(AdministratorAgentAuthorization.Live)
  ),
  AdministrationAgentDocuments.Live,
  AdministrationApiClient.Default.pipe(
    Layer.provide(
      Layer.succeed(
        AdministrationApiTransport,
        continueMutationsAfterDisconnect(handleAssistantAdministrationRequest)
      )
    )
  )
);
