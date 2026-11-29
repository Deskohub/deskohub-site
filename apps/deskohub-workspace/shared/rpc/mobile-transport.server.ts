import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import { Effect } from "effect";
import { mobileBackend } from "./workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "./workspace-rpc-client.server";

export const withMobileTransport = <A, LocalError, RemoteError, R>(
  local: Effect.Effect<A, LocalError, R>,
  remote: Parameters<typeof withWorkspaceRpcClient<A, RemoteError>>[2]
) =>
  Effect.gen(function* () {
    const { transport, preview } = yield* mobileBackend;
    if (transport === "local") return yield* local;
    return yield* withWorkspaceRpcClient(
      RequestCaller.public(baseLocale),
      preview,
      remote
    );
  });
