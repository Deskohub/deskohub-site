import {
  Client,
  type FetchLike,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Effect } from "effect";

type SendMcp = (request: Request) => Promise<Response>;

export const previewMcpUrl = (origin: string) => new URL("/api/mcp", origin);

/** Check the deployment and refuse ambient credentials before the chosen
 * transport sends an anonymous request or adds the customer's grant. */
export const createPreviewMcpFetch = (
  origin: string,
  send: SendMcp
): FetchLike => {
  const mcpUrl = previewMcpUrl(origin);
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== mcpUrl.href) {
      throw new Error("Unexpected MCP request URL");
    }
    if (request.headers.has("authorization") || request.headers.has("cookie")) {
      throw new Error("Preview MCP transport refuses ambient credentials");
    }
    return send(request);
  };
};

export const withPreviewMcpClient = <A>(
  origin: string,
  fetch: FetchLike,
  run: (mcpClient: Client, signal: AbortSignal) => Promise<A>
) => {
  const mcpUrl = previewMcpUrl(origin);
  return Effect.tryPromise(async (signal) => {
    const mcpClient = new Client(
      { name: "dhw", version: "0.0.0-preview-test" },
      { versionNegotiation: { mode: "auto" } }
    );
    try {
      await mcpClient.connect(
        new StreamableHTTPClientTransport(mcpUrl, { fetch }),
        { signal }
      );
      return await run(mcpClient, signal);
    } finally {
      await mcpClient.close();
    }
  });
};

export const withPublicMcpClient = <A>(
  origin: string,
  send: SendMcp,
  run: (mcpClient: Client, signal: AbortSignal) => Promise<A>
) => withPreviewMcpClient(origin, createPreviewMcpFetch(origin, send), run);
