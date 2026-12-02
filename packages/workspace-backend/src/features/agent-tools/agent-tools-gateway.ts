import { Context } from "effect";

/**
 * The customer MCP server as the Workspace API serves it behind the
 * EdgeGateway, or null where the API does not serve the surface.
 */
export class AgentToolsGateway extends Context.Service<
  AgentToolsGateway,
  ((request: Request) => Promise<Response>) | null
>()("@deskohub/workspace-backend/AgentToolsGateway") {}
