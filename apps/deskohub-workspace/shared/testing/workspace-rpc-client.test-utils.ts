import { Context, Effect, Layer } from "effect";
import {
  type WorkspaceRpcClient,
  WorkspaceRpcConnection,
} from "@/shared/rpc/workspace-rpc-client.server";

class SuppliedClient extends Context.Service<
  SuppliedClient,
  WorkspaceRpcClient
>()("@deskohub-workspace/testing/SuppliedWorkspaceRpcClient") {}

/**
 * Answers the website's backend calls with `client` instead of the live
 * backend, without replacing a module. Calling a method it leaves out dies.
 */
export const suppliedWorkspaceRpcClient = (
  client: Partial<WorkspaceRpcClient>
) =>
  Layer.effect(
    WorkspaceRpcConnection,
    Effect.map(SuppliedClient, (supplied) => ({
      use: (_caller, _preview, call) => call(supplied),
    }))
  ).pipe(Layer.provide(Layer.mock(SuppliedClient, client)));
