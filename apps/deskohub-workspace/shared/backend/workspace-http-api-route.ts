import { Effect } from "effect";
import {
  defineWorkspaceRoute,
  WorkspaceRouteFailure,
  type WorkspaceRouteOptions,
} from "./workspace-route";

export {
  continueMutationsAfterDisconnect,
  privateNoStoreResponses,
} from "@deskohub/workspace-backend/shared/http-api-requests";

/**
 * A Next route that hands its request to an Effect HTTP API's web handler.
 * `failureMessage` is the public message of a handler that rejects instead
 * of answering.
 */
export const defineWorkspaceHttpApiRoute = (
  {
    failureMessage,
    ...options
  }: WorkspaceRouteOptions & { readonly failureMessage: string },
  handler: (request: Request) => Promise<Response>
) =>
  defineWorkspaceRoute(options, (request) =>
    Effect.tryPromise({
      try: () => handler(request),
      catch: WorkspaceRouteFailure.internal(failureMessage),
    })
  );
