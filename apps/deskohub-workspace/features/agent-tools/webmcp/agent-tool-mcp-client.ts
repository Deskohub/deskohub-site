import {
  agentToolAccessMetaKey,
  registersAsSiteTool,
} from "@deskohub/workspace-domain/features/agent-tools/agent-tool-metadata";
import { workspaceApiRequestLimit } from "@deskohub/workspace-rpc/request-limit";
import { Data, Duration, Effect, Exit, Schedule, Schema } from "effect";

const agentToolEndpoint = "/api/mcp";
/** Serves the tools of the browser's signed-in session. */
const sessionToolEndpoint = "/api/mcp/web";

// A listing only reads, so the page gives up on it early and asks again.
const listingTimeout = Duration.seconds(45);

// A call may take as long as the server lets it: an Unlimited purchase makes
// its bookings inside the call. The page waits a little longer than the server
// works, so it never gives up on a call that is still succeeding.
const callTimeout = Duration.sum(
  workspaceApiRequestLimit,
  Duration.seconds(10)
);

/** A request to an agent tool endpoint failed in transport, HTTP, or JSON-RPC. */
export class AgentToolRequestError extends Data.TaggedError(
  "AgentToolRequestError"
)<{ readonly cause?: unknown; readonly status?: number }> {}

/**
 * Whether asking again can help: no answer, a rate limit, or a server failure
 * may pass; a refusal or an answer the page can't read won't.
 */
const mayPass = ({ cause, status }: AgentToolRequestError) =>
  !Schema.isSchemaError(cause) &&
  (status === undefined || status === 429 || status >= 500);

/**
 * Whether the server refused the request before running the tool. After any
 * other failure (no answer, a lost or unreadable one, a server error) the tool
 * may have run.
 */
export const isRefusal = ({ status }: AgentToolRequestError) =>
  status !== undefined && status >= 400 && status < 500;

// JSON object members a schema doesn't name, kept as they arrive.
const otherMembers = [Schema.Record(Schema.String, Schema.Json)] as const;

// A published tool input is a JSON Schema object; registration passes every
// keyword through, so decoding keeps the ones not named here.
const publishedInputSchemaSchema = Schema.StructWithRest(
  Schema.Struct({
    type: Schema.Literal("object"),
    properties: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  }),
  otherMembers
);

const publishedAgentToolSchema = Schema.Struct({
  name: Schema.String,
  title: Schema.optionalKey(Schema.String),
  description: Schema.String,
  inputSchema: publishedInputSchemaSchema,
  annotations: Schema.optionalKey(
    Schema.Struct({ readOnlyHint: Schema.optionalKey(Schema.Boolean) })
  ),
  _meta: Schema.optionalKey(
    Schema.Struct({
      [agentToolAccessMetaKey]: Schema.optionalKey(Schema.String),
      ui: Schema.optionalKey(
        Schema.Struct({ resourceUri: Schema.optionalKey(Schema.String) })
      ),
    })
  ),
});

/** An agent tool as `/api/mcp` publishes it in `tools/list`. */
export type PublishedAgentTool = typeof publishedAgentToolSchema.Type;

/** Whether the site registers a published tool (`registersAsSiteTool`). */
export const isSiteTool = ({ _meta }: PublishedAgentTool) =>
  registersAsSiteTool({
    access: _meta?.[agentToolAccessMetaKey],
    viewUri: _meta?.ui?.resourceUri,
  });

const toolsListResponseSchema = Schema.Struct({
  result: Schema.Struct({ tools: Schema.Array(publishedAgentToolSchema) }),
});

// The typed error a tool returns instead of a result: a `code`, a localized
// `message`, and any details the tool adds.
const agentToolCallErrorSchema = Schema.StructWithRest(
  Schema.Struct({
    error: Schema.StructWithRest(
      Schema.Struct({ code: Schema.String, message: Schema.String }),
      otherMembers
    ),
  }),
  otherMembers
);

const toolCallResponseSchema = Schema.Struct({
  result: Schema.Union([
    Schema.Struct({
      isError: Schema.Literal(true),
      structuredContent: agentToolCallErrorSchema,
    }),
    Schema.Struct({
      isError: Schema.optionalKey(Schema.Literal(false)),
      structuredContent: Schema.Unknown,
    }),
  ]),
});

// Only a listing is ever repeated: a call may have changed something before
// its answer was lost, so the agent decides whether to send it again.
const listTools = (endpoint: string) =>
  postAgentToolRequest(
    toolsListResponseSchema,
    "tools/list",
    {},
    endpoint,
    listingTimeout
  ).pipe(
    Effect.retry({
      schedule: Schedule.exponential("1 second"),
      times: 2,
      while: mayPass,
    }),
    Effect.map(({ result }) => result.tools)
  );

/**
 * A minimal same-origin client for the stateless `/api/mcp` endpoint. It sends
 * sessionless JSON-RPC requests, which the endpoint answers without
 * `initialize`, so the browser needs no MCP SDK for two methods.
 */
export const listAgentTools = listTools(agentToolEndpoint);

/** The tools of the signed-in session; none when signed out or closed. */
export const listSessionTools = listTools(sessionToolEndpoint).pipe(
  Effect.catchIf(
    ({ status }) => status === 401 || status === 404,
    () => Effect.succeed([])
  )
);

/** Calls a public tool. Only the session can quote with a customer's pass. */
export const callAgentTool = (name: string, input: Schema.JsonObject) =>
  callTool(
    name,
    input,
    name === "get_quote" && Object.hasOwn(input, "pass_id")
      ? sessionToolEndpoint
      : agentToolEndpoint
  );

/** Calls a tool `listSessionTools` listed. */
export const callSessionTool = (name: string, input: Schema.JsonObject) =>
  callTool(name, input, sessionToolEndpoint);

const preparationQuoteResponse = Schema.Union([
  Schema.Struct({ quote: Schema.Unknown }),
  agentToolCallErrorSchema,
]);

/** The browser form consumes the signed quote before returning the public result. */
export const quotePassForPreparation = (input: Schema.JsonObject) =>
  postResponse(
    preparationQuoteResponse,
    `${sessionToolEndpoint}/prepare-quote`,
    input,
    callTimeout
  ).pipe(
    Effect.map((result) =>
      "quote" in result
        ? { isError: false as const, structuredContent: result.quote }
        : { isError: true as const, structuredContent: result }
    )
  );

const callTool = (name: string, input: Schema.JsonObject, endpoint: string) =>
  postAgentToolRequest(
    toolCallResponseSchema,
    "tools/call",
    {
      name,
      arguments: input,
    },
    endpoint,
    callTimeout
  ).pipe(Effect.map(({ result }) => result));

function postAgentToolRequest<S extends Schema.Top>(
  responseSchema: S,
  method: string,
  params: Schema.JsonObject,
  endpoint: string,
  timeout: Duration.Duration
) {
  return postResponse(
    responseSchema,
    endpoint,
    { jsonrpc: "2.0", id: 1, method, params },
    timeout
  );
}

function postResponse<S extends Schema.Top>(
  responseSchema: S,
  endpoint: string,
  body: Schema.JsonObject,
  timeout: Duration.Duration
) {
  // One controller spans the headers and the body, so an interruption or
  // failure before the body is read aborts the request.
  return Effect.acquireRelease(
    Effect.sync(() => new AbortController()),
    (request, exit) =>
      Exit.isSuccess(exit) ? Effect.void : Effect.sync(() => request.abort())
  ).pipe(
    Effect.flatMap((request) =>
      Effect.tryPromise({
        try: () =>
          fetch(endpoint, {
            method: "POST",
            headers: {
              Accept: "application/json, text/event-stream",
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
            credentials: "same-origin",
            signal: request.signal,
          }),
        catch: (cause) => new AgentToolRequestError({ cause }),
      })
    ),
    Effect.filterOrFail(
      (response) => response.ok,
      (response) => new AgentToolRequestError({ status: response.status })
    ),
    Effect.flatMap((response) =>
      Effect.tryPromise({
        try: () => response.text(),
        catch: (cause) => new AgentToolRequestError({ cause }),
      })
    ),
    Effect.scoped,
    Effect.timeout(timeout),
    Effect.map(getJsonRpcMessage),
    Effect.flatMap((message) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(responseSchema))(message)
    ),
    Effect.mapError((cause) =>
      cause instanceof AgentToolRequestError
        ? cause
        : new AgentToolRequestError({ cause })
    )
  );
}

/**
 * The endpoint answers with a JSON body or a single-message event stream,
 * depending on the protocol leg; the stream's message is its last `data:`
 * line.
 */
function getJsonRpcMessage(body: string) {
  const data = body.split("\n").findLast((line) => line.startsWith("data:"));
  return data === undefined ? body : data.slice("data:".length);
}
