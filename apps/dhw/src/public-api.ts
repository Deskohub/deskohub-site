import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Effect } from "effect";
import { DHW_VERSION } from "./build-info";
import { DhwConfig } from "./config/dhw-config.service";

/**
 * Runs `use` with the selected Workspace's anonymous public API. The staff
 * client's headers and session never enter these calls.
 */
export const usePublicApi = <A>(
  use: (client: Client, signal: AbortSignal) => Promise<A>
) =>
  Effect.gen(function* () {
    const { baseUrl } = yield* DhwConfig;
    // The client doesn't pass a signal to the request that negotiates the
    // protocol. Closing the transport ends every request, whenever `use` is
    // interrupted, so nothing keeps the process running.
    return yield* Effect.acquireUseRelease(
      Effect.sync(
        () => new StreamableHTTPClientTransport(new URL("/api/mcp", baseUrl))
      ),
      (transport) =>
        Effect.tryPromise(async (signal) => {
          const client = new Client(
            { name: "dhw", version: DHW_VERSION },
            { versionNegotiation: { mode: "auto" } }
          );
          await client.connect(transport, { signal });
          return await use(client, signal);
        }),
      (transport) => Effect.promise(() => transport.close())
    );
  });

export const callPublicTool = async (
  client: Client,
  tool: {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  },
  signal: AbortSignal
) => {
  const result = await client.callTool(tool, { signal });
  if (result.isError)
    throw new Error(
      "The public request failed. Check --schema and the selected Workspace."
    );
  return result;
};
