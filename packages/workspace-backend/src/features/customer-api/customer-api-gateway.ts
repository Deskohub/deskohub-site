import { Context, Layer } from "effect";

/**
 * The customer API's web handler as the Workspace API serves it behind the
 * EdgeGateway, or null where the API does not serve the surface.
 */
export class CustomerApiGateway extends Context.Service<
  CustomerApiGateway,
  ((request: Request) => Promise<Response>) | null
>()("@deskohub/workspace-backend/CustomerApiGateway") {
  /** The API does not serve the customer surface; its exchanges answer 503. */
  static Unserved = Layer.succeed(CustomerApiGateway, null);
}
