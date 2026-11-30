import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { Effect } from "effect";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { administrationBackend } from "./workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "./workspace-rpc-client.server";

/**
 * Runs administration work where `WORKSPACE_ADMIN_TRANSPORT` places
 * it: here, or on the Workspace backend as the signed-in administrator of
 * this request. The backend reads the administrator grant again, so the
 * website's own gate only decides between sign-in and the ordinary 404.
 * Administration answers are never cached.
 */
export const withAdministrationTransport = <A, LocalError, RemoteError, R>(
  locale: SupportedLocale,
  local: Effect.Effect<A, LocalError, R>,
  remote: Parameters<typeof withWorkspaceRpcClient<A, RemoteError>>[2]
) =>
  Effect.gen(function* () {
    const { transport, preview } = yield* administrationBackend;
    if (transport === "local") return yield* local;
    const headers = yield* currentRequestHeaders;
    return yield* withWorkspaceRpcClient(
      RequestCaller.customer(headers, locale),
      preview,
      remote,
      "protected-reservation"
    );
  });
