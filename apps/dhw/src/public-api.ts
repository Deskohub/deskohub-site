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
    return yield* Effect.tryPromise(async (signal) => {
      const client = new Client(
        { name: "dhw", version: DHW_VERSION },
        { versionNegotiation: { mode: "auto" } }
      );
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL("/api/mcp", baseUrl)),
          { signal }
        );
        return await use(client, signal);
      } finally {
        await client.close();
      }
    });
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
