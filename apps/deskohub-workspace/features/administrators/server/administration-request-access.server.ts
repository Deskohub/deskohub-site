import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import { Effect } from "effect";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import {
  currentRequestHeaders,
  withWorkspaceRequestContext,
} from "@/shared/backend/workspace-request-context";
import { withBackendDeadline } from "@/shared/rpc/backend-deadline.server";
import { administrationBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { currentAdministratorAccess } from "../backend/current-administrator";
import { administratorAccessLayer } from "./administrator-access-layer.server";

/** How long an administration page load waits for the backend's gate. */
const administrationAccessDeadline = "10 seconds";

/**
 * Who an administration page request acts as, read where
 * `WORKSPACE_ADMIN_TRANSPORT` places the read. A backend call past its
 * deadline fails, so the proxy answers 503.
 */
const administrationRequestAccess = Effect.gen(function* () {
  const { transport, preview } = yield* administrationBackend;
  if (transport === "local") {
    return yield* currentAdministratorAccess.pipe(
      Effect.map((access) => access.kind),
      Effect.provide(administratorAccessLayer)
    );
  }
  return yield* withWorkspaceRpcClient(
    RequestCaller.customer(yield* currentRequestHeaders, baseLocale),
    preview,
    (client) => client.currentAdministrationAccess(),
    "protected-reservation"
  ).pipe(withBackendDeadline(preview, administrationAccessDeadline));
});

/**
 * The proxy's runtime edge for {@link administrationRequestAccess}, read from
 * the request's own headers. Pages stream behind a static shell, so the proxy
 * has to refuse a signed-in account without the grant before the shell is
 * sent; the page guards still check again.
 */
export const readAdministrationRequestAccess = (headers: Headers) =>
  administrationRequestAccess.pipe(
    withWorkspaceRequestContext(headers),
    runWorkspaceEffect("administrator.request-access", { boundary: "route" })
  );
