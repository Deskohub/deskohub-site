type ToolCallHandler = (
  name: string,
  args: Record<string, unknown>
) => {
  readonly isError?: boolean;
  readonly content: ReadonlyArray<{
    readonly type: "text";
    readonly text: string;
  }>;
  readonly structuredContent?: Record<string, unknown>;
};

/**
 * A Workspace whose anonymous public API answers `list_offerings` with
 * `offerings` or delegates tool calls to `onToolCall`. It never answers a
 * request for the `held` method; `heldClosed` settles when the caller drops
 * that request's connection.
 */
export const servePublicApi = ({
  offerings = {},
  held,
  onToolCall,
  httpStatus,
}: {
  readonly offerings?: Record<string, unknown>;
  readonly held?: string;
  readonly onToolCall?: ToolCallHandler;
  readonly httpStatus?: number;
}) => {
  const calls: string[] = [];
  const callArgs: Array<{
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }> = [];
  const heldReceived = Promise.withResolvers<void>();
  const heldClosed = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // The server itself must not drop a held request.
    idleTimeout: 0,
    async fetch(request) {
      if (
        request.method !== "POST" ||
        new URL(request.url).pathname !== "/api/mcp" ||
        request.headers.has("authorization")
      )
        return new Response(null, { status: 403 });
      if (httpStatus !== undefined) {
        return new Response(null, { status: httpStatus });
      }
      const { id, method, params } = await request.json();
      if (method === held) {
        request.signal.addEventListener("abort", () => heldClosed.resolve());
        heldReceived.resolve();
        return new Promise<Response>(() => {});
      }
      if (id === undefined) return new Response(null, { status: 202 });
      if (method === "initialize")
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "workspace", version: "1" },
          },
        });
      if (method === "tools/list")
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            tools: [
              { name: "list_offerings", inputSchema: { type: "object" } },
              { name: "check_availability", inputSchema: { type: "object" } },
              { name: "get_quote", inputSchema: { type: "object" } },
            ],
          },
        });
      if (method !== "tools/call") return new Response(null, { status: 400 });
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      calls.push(params.name);
      callArgs.push({ name: params.name, arguments: args });
      if (onToolCall !== undefined) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: onToolCall(params.name, args),
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [], structuredContent: offerings },
      });
    },
  });
  return {
    calls,
    callArgs,
    heldReceived: heldReceived.promise,
    heldClosed: heldClosed.promise,
    workspace: server.url.origin,
    [Symbol.dispose]: () => void server.stop(true),
  };
};
