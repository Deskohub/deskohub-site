import { Context } from "effect";

/**
 * The administration API's web handler as the Workspace API serves it behind
 * the EdgeGateway, or null where the API does not serve the surface.
 */
export class AdminApiGateway extends Context.Service<
  AdminApiGateway,
  ((request: Request) => Promise<Response>) | null
>()("@deskohub/workspace-backend/AdminApiGateway") {}
