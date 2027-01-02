import { previewRpcPath } from "@deskohub/workspace-cloud-run/preview-generation";
import { Effect } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import type { RpcServer } from "effect/rpc";

export { previewRpcPath };

export const workspaceRpcOptions = {
  path: "/rpc",
  protocol: "http",
  spanPrefix: "WorkspaceRpc",
  disableFatalDefects: true,
} satisfies Pick<
  Parameters<typeof RpcServer.layerHttp>[0],
  "path" | "protocol" | "spanPrefix" | "disableFatalDefects"
>;

export type WorkspaceRpcPath =
  | typeof workspaceRpcOptions.path
  | typeof previewRpcPath;

export const privateRpcResponses = HttpRouter.middleware(
  Effect.map(HttpServerResponse.setHeader("cache-control", "private, no-store"))
).layer;
