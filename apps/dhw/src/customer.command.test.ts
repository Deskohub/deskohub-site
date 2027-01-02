import { expect, test } from "bun:test";
import { entryPackTerms } from "@deskohub/workspace-domain/features/passes/entry-pack-terms";
import { dhwRunTimeout, runDhw } from "./testing/dhw-process";

test(
  "customer sign-in hands off to the website and returns to the profile",
  async () => {
    const workspace = "https://workspace.example.test";
    const run = await runDhw(["customer", "session", "sign-in", "--json"], {
      workspace,
    });
    expect(run.exitCode).toBe(0);
    const result = JSON.parse(run.stdout);
    expect(result.status).toBe("customer_action_required");
    const destination = new URL(result.url);
    expect(destination.origin).toBe(workspace);
    expect(destination.pathname).toBe("/auth/sign-in");
    expect(destination.searchParams.get("returnTo")).toBe("/account/profile");
    expect(run.egress).toEqual([]);
  },
  dhwRunTimeout
);

test(
  "customer billing directs the customer to the site without contacting a provider",
  async () => {
    const workspace = "https://workspace.example.test";
    const run = await runDhw(["customer", "billing", "--json"], { workspace });
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      status: "customer_action_required",
      url: `${workspace}/account/billing`,
    });
    expect(run.egress).toEqual([]);
  },
  dhwRunTimeout
);

test(
  "leaves stopping renewal to the signed-in customer without making a staff request",
  async () => {
    const requests: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        requests.push(new URL(request.url).pathname);
        return new Response(null, { status: 403 });
      },
    });
    try {
      const run = await runDhw(
        ["customer", "subscriptions", "cancel-renewal", "--json"],
        { workspace: server.url.origin }
      );
      expect(run.exitCode).toBe(0);
      expect(JSON.parse(run.stdout)).toMatchObject({
        status: "customer_action_required",
        url: new URL("/account/passes", server.url).href,
      });
      expect(requests).toEqual([]);
      expect(run.egress).toEqual([]);
    } finally {
      server.stop(true);
    }
  },
  dhwRunTimeout
);

test(
  "reads public offerings at the selected Workspace without staff authorization",
  async () => {
    const calls: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (
          request.method !== "POST" ||
          new URL(request.url).pathname !== "/api/mcp" ||
          request.headers.has("authorization")
        )
          return new Response(null, { status: 403 });
        const { id, method, params } = await request.json();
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
              ],
            },
          });
        if (method !== "tools/call") return new Response(null, { status: 400 });
        calls.push(params.name);
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [],
            structuredContent: { venue: "Test Workspace" },
          },
        });
      },
    });
    try {
      const run = await runDhw(["customer", "offerings", "--json"], {
        workspace: server.url.origin,
      });
      expect(run.exitCode).toBe(0);
      expect(JSON.parse(run.stdout)).toEqual({ venue: "Test Workspace" });
      expect(calls).toEqual(["list_offerings"]);
      expect(run.egress).toEqual([]);
    } finally {
      server.stop(true);
    }
  },
  dhwRunTimeout
);

test.each(["cowork", "status"])(
  "customer checkout %s neither changes a booking nor offers to pay one",
  async (operation) => {
    const requests: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        requests.push(new URL(request.url).pathname);
        return new Response(null, { status: 403 });
      },
    });
    try {
      const run = await runDhw(["customer", "checkout", operation, "--json"], {
        workspace: server.url.origin,
      });
      expect(run.exitCode).toBe(0);
      const { status, url } = JSON.parse(run.stdout);
      expect(status).toBe("customer_action_required");
      // The website shows whether the order can still be paid.
      expect(new URL(url).pathname).not.toContain("/checkout");
      expect(requests).toEqual([]);
      expect(run.egress).toEqual([]);
    } finally {
      server.stop(true);
    }
  },
  dhwRunTimeout
);

test.each([
  ["cowork", "/reservation/cowork"],
  ["meeting-room", "/reservation/meeting-room"],
  ["office", "/reservation/office"],
  ["table", "/reservation/table"],
  ["status", "/account/reservations"],
] as const)(
  "customer checkout %s leaves consent, saved-card selection and status with the signed-in customer",
  async (operation, path) => {
    const workspace = "https://workspace.example.test";
    const run = await runDhw(["customer", "checkout", operation, "--json"], {
      workspace,
    });
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      status: "customer_action_required",
      url: new URL(path, workspace).href,
      instruction: expect.stringContaining(
        operation === "status" ? "payment status" : "saved card"
      ),
    });
    expect(run.egress).toEqual([]);
  },
  dhwRunTimeout
);

test.each([
  ["resources", "gallery", "/gallery"],
  ["resources", "faq", "/faq"],
  ["passes", "buy-pack", "/passes/entry-pack"],
  ["passes", "resend-gift", "/account/passes"],
  ["profile", "read", "/account/profile"],
  ["payment-methods", "list", "/account/billing"],
  ["payment-methods", "start-enrollment", "/account/billing"],
  ["payment-methods", "remove", "/account/billing"],
  ["billing", "update", "/account/billing"],
  ["billing", "lookup-company", "/account/billing"],
  ["privacy", "export-data", "/account/legal"],
  ["privacy", "export-data-availability", "/account/legal"],
  ["reservations", "invoice", "/account/billing"],
  ["team-table", "prepare-checkout", "/reservation/table"],
  ["reservations", "list-invited", "/app/reservations"],
  ["booking", "choose-payment-method", "/pricing"],
])(
  "customer %s %s returns a pending browser action without sending a request",
  async (group, operation, path) => {
    const run = await runDhw(["customer", group, operation, "--json"], {
      workspace: "http://127.0.0.1:3018",
    });
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      status: "customer_action_required",
      url: `http://127.0.0.1:3018${path}`,
    });
    expect(run.egress).toEqual([]);
  },
  dhwRunTimeout
);

test(
  "buying a pack states its terms before the customer opens the website",
  async () => {
    const workspace = "https://workspace.example.test";
    const run = await runDhw(["customer", "passes", "buy-pack", "--json"], {
      workspace,
    });
    expect(run.exitCode).toBe(0);
    const result = JSON.parse(run.stdout);
    expect(result.url).toBe(`${workspace}/passes/entry-pack`);
    expect(result.instruction).toContain(entryPackTerms);
  },
  dhwRunTimeout
);
