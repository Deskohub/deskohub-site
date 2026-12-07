import { routerRequestContext } from "@deskohub/workspace-backend/shared/router-request-context";
import { withWorkspaceRequestContext } from "./workspace-request-context";

/**
 * Serves each routed request in its own context, as
 * `withWorkspaceRequestContext` gives a Next route or action: its headers,
 * consented visitor, and agent category. Without it, `currentRequestHeaders`
 * in a handler from `toWorkspaceWebHandler` falls back to Next's request
 * store.
 */
export const WorkspaceRouterRequestContext = routerRequestContext((headers) =>
  withWorkspaceRequestContext(headers)
);
