import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { Effect, Layer } from "effect";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { administrationBackend } from "./workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "./workspace-rpc-client.server";

/**
 * Runs administration work on the Workspace backend as the signed-in
 * administrator of this request. The backend reads the administrator grant
 * again. Administration answers are never cached.
 */
export const withAdministrationBackend = <A, RemoteError>(
  locale: SupportedLocale,
  remote: Parameters<typeof withWorkspaceRpcClient<A, RemoteError>>[2]
) =>
  Effect.gen(function* () {
    const { preview } = yield* administrationBackend;
    const headers = yield* currentRequestHeaders;
    return yield* withWorkspaceRpcClient(
      RequestCaller.customer(headers, locale),
      preview,
      remote,
      "protected-reservation"
    );
  });

export { orWhenUnsupported } from "./backend-compatibility.server";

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
    const { transport } = yield* administrationBackend;
    if (transport === "local") return yield* local;
    return yield* withAdministrationBackend(locale, remote);
  });

/**
 * The services an administration area runs on where
 * `WORKSPACE_ADMIN_TRANSPORT` places it: built here, or as an adapter whose
 * calls go to the Workspace backend through
 * {@link withAdministrationBackend}.
 */
export const administrationTransportLayer = <
  ROut,
  LocalError,
  LocalIn,
  RemoteError,
  RemoteIn,
>(
  local: Layer.Layer<ROut, LocalError, LocalIn>,
  remote: Layer.Layer<ROut, RemoteError, RemoteIn>
) =>
  Layer.unwrap(
    Effect.map(
      administrationBackend,
      ({
        transport,
      }): Layer.Layer<ROut, LocalError | RemoteError, LocalIn | RemoteIn> =>
        transport === "local" ? local : remote
    )
  );
