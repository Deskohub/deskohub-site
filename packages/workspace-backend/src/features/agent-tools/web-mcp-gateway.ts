import { Context } from "effect";

/**
 * The site's WebMCP server as the Workspace API serves it behind the
 * EdgeGateway, or null where the API does not serve the surface.
 */
export class WebMcpGateway extends Context.Service<
  WebMcpGateway,
  ((request: Request) => Promise<Response>) | null
>()("@deskohub/workspace-backend/WebMcpGateway") {}
