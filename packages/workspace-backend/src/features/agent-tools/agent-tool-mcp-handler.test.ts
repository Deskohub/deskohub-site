import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import * as McpServerSdk from "@modelcontextprotocol/server";
import { ConfigProvider, Effect, Layer, Logger, References } from "effect";
import { AgentTrafficEvents } from "../../shared/backend/agent-traffic/agent-traffic-events";
import { RequestBudget } from "../../shared/backend/request-budget/request-budget.service";
import { CustomerAgentAuthorization } from "../account/backend/auth/customer-agent-authorization.service";
import { AgentToolAdmission } from "./agent-tool-admission.service";
import { AgentToolViewDocuments } from "./agent-tool-view";

type McpHandlerOptions = NonNullable<
  Parameters<typeof McpServerSdk.createMcpHandler>[1]
>;

// The SDK's handler, with a hook to fail it the way a broken server or a
// thrown transport failure would, and to report after it answered.
const createMcpHandler = McpServerSdk.createMcpHandler;
let fault: "none" | "server" | "fetch" = "none";
let reportLater: McpHandlerOptions["onerror"];
mock.module("@modelcontextprotocol/server", () => ({
  ...McpServerSdk,
  createMcpHandler: (
    ...[makeServer, options]: Parameters<typeof createMcpHandler>
  ) => {
    reportLater = options?.onerror;
    const handler = createMcpHandler((context) => {
      if (fault === "server") throw new Error("The server failed to build");
      return makeServer(context);
    }, options);
    return {
      ...handler,
      fetch: (request: Request) => {
        if (fault !== "fetch") return handler.fetch(request);
        options?.onerror?.(new Error("The transport failed"));
        return Promise.reject(new Error("The transport failed"));
      },
    };
  },
}));

const { answerAgentToolMcpRequest, serveBrowserAgentToolMcpRequest } =
  await import("./agent-tool-mcp-handler");

const siteOrigin = "https://workspace.example";

const toLogEntry = ({ logLevel, message, fiber }: Logger.Options<unknown>) => ({
  level: logLevel,
  message,
  annotations: fiber.getRef(References.CurrentLogAnnotations),
});

let logs: Array<ReturnType<typeof toLogEntry>> = [];
const captureLogs = Logger.layer([
  Logger.make((options) => {
    logs.push(toLogEntry(options));
  }),
]);

let unhandledRejections: unknown[] = [];
const recordUnhandledRejection: NodeJS.UnhandledRejectionListener = (
  reason
) => {
  unhandledRejections.push(reason);
};

beforeEach(() => {
  logs = [];
  unhandledRejections = [];
  process.on("unhandledRejection", recordUnhandledRejection);
});

// The SDK mock stays in place for later files in the same process, so it
// passes through once each test ends.
afterEach(() => {
  fault = "none";
  reportLater = undefined;
  process.off("unhandledRejection", recordUnhandledRejection);
});

const mcpRequest = ({
  contentType = "application/json",
  body = { jsonrpc: "2.0", id: 1, method: "tools/list" },
}: {
  readonly contentType?: string;
  readonly body?: unknown;
} = {}) =>
  new Request(`${siteOrigin}/api/mcp/web`, {
    method: "POST",
    headers: {
      origin: siteOrigin,
      accept: "application/json, text/event-stream",
      "content-type": contentType,
    },
    body: JSON.stringify(body),
  });

const services = Layer.mergeAll(
  AgentToolAdmission.admittedAtEdge,
  Layer.succeed(AgentTrafficEvents, { record: () => Effect.void }),
  Layer.succeed(AgentToolViewDocuments, new Map()),
  Layer.mock(RequestBudget, {}),
  // A request without a token never reaches it.
  Layer.mock(CustomerAgentAuthorization, {}),
  ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      WORKSPACE_DEPLOYMENT_STAGE: "preview",
      WORKSPACE_PUBLIC_ORIGIN: siteOrigin,
    })
  ),
  captureLogs
);

const serve = (request: Request) =>
  Effect.runPromise(
    serveBrowserAgentToolMcpRequest<never>({ tools: [], request }).pipe(
      Effect.provide(services)
    )
  );

/** The customer server's reply, which streams while its scope is open. */
const serveCustomer = (request: Request) =>
  Effect.runPromise(
    answerAgentToolMcpRequest<never>({
      tools: [],
      instructions: "",
      client: "other",
      request: { request, messages: [] },
    }).pipe(Effect.provide(services))
  );

const transportLogs = () =>
  logs.filter(
    ({ message }) =>
      Array.isArray(message) &&
      String(message[0]).startsWith("Agent tool MCP request")
  );

// Lets a log or rejection started outside the Effect run settle.
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test.each([
  ["a body that isn't JSON", "text/plain", { jsonrpc: "2.0" }],
  ["JSON that isn't JSON-RPC", "application/json", { hello: "world" }],
])(
  "warns, without an error, when the SDK rejects %s",
  async (_, contentType, body) => {
    const response = await serve(mcpRequest({ contentType, body }));
    await response.body?.cancel();

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(transportLogs()).toEqual([
      {
        level: "Warn",
        message: [
          "Agent tool MCP request was rejected",
          { cause: expect.any(Error), statusCode: response.status },
        ],
        annotations: expect.objectContaining({
          surface: "browser",
          method: "POST",
        }),
      },
    ]);
  }
);

test("logs an error when the MCP server fails to build", async () => {
  fault = "server";
  const response = await serve(mcpRequest());
  await response.body?.cancel();

  expect(response.status).toBe(500);
  expect(transportLogs()).toEqual([
    {
      level: "Error",
      message: [
        "Agent tool MCP request failed",
        { cause: expect.any(Error), statusCode: 500 },
      ],
      annotations: expect.objectContaining({
        surface: "browser",
        method: "POST",
      }),
    },
  ]);
});

test("logs an error when the transport throws", async () => {
  fault = "fetch";
  const failure = await serve(mcpRequest()).then(
    () => undefined,
    (cause: unknown) => cause
  );

  expect(failure).toBeDefined();
  expect(transportLogs()).toEqual([
    {
      level: "Error",
      message: ["Agent tool MCP request failed", { cause: expect.any(Error) }],
      annotations: expect.objectContaining({
        surface: "browser",
        method: "POST",
      }),
    },
  ]);
});

test("logs a report made after the answer, and drops one made after the request ended", async () => {
  const response = await serveCustomer(mcpRequest());
  expect(response.status).toBe(200);
  expect(transportLogs()).toEqual([]);

  reportLater?.(new Error("The stream failed"));
  await settle();
  expect(transportLogs()).toEqual([
    {
      level: "Error",
      message: [
        "Agent tool MCP request failed",
        { cause: expect.any(Error), statusCode: 200 },
      ],
      annotations: expect.objectContaining({ surface: "customer" }),
    },
  ]);

  await response.text();
  reportLater?.(new Error("The handler failed after the request"));
  await settle();
  expect(transportLogs()).toHaveLength(1);
  expect(unhandledRejections).toEqual([]);
});

test("the browser transport refuses a stream that stays open", async () => {
  const response = await serve(
    mcpRequest({
      body: {
        jsonrpc: "2.0",
        id: 7,
        method: "subscriptions/listen",
        params: {},
      },
    })
  );

  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ id: 7, error: {} });
});
