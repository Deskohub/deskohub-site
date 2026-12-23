import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import { AgentToolAdmission } from "@deskohub/workspace-backend/features/agent-tools/agent-tool-admission.service";
import { AgentToolViewDocuments } from "@deskohub/workspace-backend/features/agent-tools/agent-tool-view";
import { AgentTrafficEvents } from "@deskohub/workspace-backend/shared/backend/agent-traffic/agent-traffic-events";
import { RequestBudget } from "@deskohub/workspace-backend/shared/backend/request-budget/request-budget.service";
import { Effect, Layer, Schema } from "effect";

const { defineAgentTool } = await import(
  "@deskohub/workspace-backend/features/agent-tools/agent-tool"
);
const { serveBrowserAgentToolMcpRequest } = await import(
  "@deskohub/workspace-backend/features/agent-tools/agent-tool-mcp-handler"
);
const webMcp = await import(
  "@deskohub/workspace-backend/features/agent-tools/web-mcp"
);

/** A purchase that has started and finishes when the test releases it. */
const makePurchase = () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const outcome = Promise.withResolvers<"finished" | "interrupted">();
  let runs = 0;
  const tool = defineAgentTool({
    name: "start_pass_purchase",
    title: "Start a purchase",
    description: "Starts a purchase.",
    input: Schema.Struct({}),
    output: Schema.Struct({ pay_url: Schema.String }),
    access: "public",
    readOnly: false,
    unavailableCode: "passes_unavailable",
    run: () =>
      Effect.sync(() => {
        runs += 1;
        started.resolve();
      }).pipe(
        Effect.andThen(Effect.promise((_signal) => release.promise)),
        Effect.andThen(Effect.sync(() => outcome.resolve("finished"))),
        Effect.as({ pay_url: "https://workspace.example/pay" }),
        Effect.onInterrupt(() =>
          Effect.sync(() => outcome.resolve("interrupted"))
        )
      ),
  });
  return { tool, started, release, outcome, runs: () => runs };
};

let purchase = makePurchase();

// The route, its transport and the MCP server are real. Only the signed-in
// session and the purchase behind the tool are stand-ins.
mock.module("@deskohub/workspace-backend/features/agent-tools/web-mcp", () => ({
  ...webMcp,
  serveBrowserPassTools: (request: Request) =>
    serveBrowserAgentToolMcpRequest<never>({
      tools: [purchase.tool],
      request,
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          AgentToolAdmission.admittedAtEdge,
          Layer.succeed(AgentTrafficEvents, { record: () => Effect.void }),
          Layer.succeed(AgentToolViewDocuments, new Map()),
          Layer.mock(RequestBudget, {})
        )
      )
    ),
}));
mock.module("@/features/agent-tools/browser-pass-request", () => ({
  serveBrowserPassRequest: (
    _request: Request,
    serve: (accountId: string) => Effect.Effect<Response>
  ) => serve("synthetic-account"),
}));

const { POST } = await import("./route");

const siteOrigin = "http://localhost:3000";

const callPurchase = (signal?: AbortSignal) =>
  new Request(`${siteOrigin}/api/mcp/web`, {
    method: "POST",
    signal,
    headers: {
      origin: siteOrigin,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "start_pass_purchase", arguments: {} },
    }),
  });

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("finishes a started purchase after the tab closes, running it once", async () => {
  purchase = makePurchase();
  const tab = new AbortController();
  const response = POST(callPurchase(tab.signal));
  // Next.js cancels the reply's body when the browser is gone.
  const closed = response.then(
    (reply) => reply.body?.cancel(),
    () => undefined
  );
  await purchase.started.promise;
  await settle();

  tab.abort();
  await settle();
  purchase.release.resolve();

  expect(await purchase.outcome.promise).toBe("finished");
  await closed;
  expect(purchase.runs()).toBe(1);
  // The transport around the handler kept running too.
  expect((await response).status).toBe(200);
});

test("finishes a started purchase when only the reply's body is cancelled", async () => {
  purchase = makePurchase();
  const closed = POST(callPurchase()).then((reply) => reply.body?.cancel());
  await purchase.started.promise;
  await settle();
  purchase.release.resolve();

  expect(await purchase.outcome.promise).toBe("finished");
  await closed;
});

test("answers a purchase whose tab stays open", async () => {
  purchase = makePurchase();
  purchase.release.resolve();

  const reply = await POST(callPurchase());

  expect(reply.status).toBe(200);
  expect(await reply.text()).toContain("https://workspace.example/pay");
});
