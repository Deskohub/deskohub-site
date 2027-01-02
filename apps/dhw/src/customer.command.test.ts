import { expect, test } from "bun:test";
import { passHandoffs } from "@deskohub/workspace-ports";
import { dhwRunTimeout, runDhw } from "./testing/dhw-process";
import { servePublicApi } from "./testing/public-api-server";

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
    using server = servePublicApi({ offerings: { venue: "Test Workspace" } });
    const run = await runDhw(["customer", "offerings", "--json"], {
      workspace: server.workspace,
    });
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ venue: "Test Workspace" });
    expect(server.calls).toEqual(["list_offerings"]);
    expect(run.egress).toEqual([]);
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

const { path: buyPackPath, instruction: buyPackInstruction } =
  passHandoffs.passes.buyPack;

test.each(["Coffee costs CZK 50 a day.", "Coffee costs CZK 60 a day."])(
  "buying a pack states what the selected Workspace offers now: %s",
  async (terms) => {
    using server = servePublicApi({ offerings: { entry_pack_terms: terms } });
    const run = await runDhw(["customer", "passes", "buy-pack", "--json"], {
      workspace: server.workspace,
    });
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      status: "customer_action_required",
      url: `${server.workspace}${buyPackPath}`,
      instruction: `${buyPackInstruction} ${terms}`,
    });
    expect(server.calls).toEqual(["list_offerings"]);
    expect(run.egress).toEqual([]);
  },
  dhwRunTimeout
);

test(
  "buying a pack still links the page, without figures, when the Workspace gives no terms",
  async () => {
    using withoutTerms = servePublicApi({
      offerings: { venue: "Test Workspace" },
    });
    for (const workspace of [
      withoutTerms.workspace,
      // Nothing listens on the discard port.
      "http://127.0.0.1:9",
    ]) {
      const run = await runDhw(["customer", "passes", "buy-pack", "--json"], {
        workspace,
      });
      expect(run.exitCode).toBe(0);
      const { url, instruction } = JSON.parse(run.stdout);
      expect(url).toBe(`${workspace}${buyPackPath}`);
      expect(instruction.length).toBeGreaterThan(buyPackInstruction.length);
      expect(instruction).not.toMatch(/\d/);
    }
  },
  dhwRunTimeout
);

test.each([
  ["a blank answer", "  "],
  ["terminal controls", "sample\u001b[2K\rsecond line"],
  ["an invisible letter", "\u3164"],
  ["reversed digits", "Coffee \u202e05\u202c CZK"],
])(
  "buying a pack replaces %s with the notice and keeps the link",
  async (_, terms) => {
    using server = servePublicApi({ offerings: { entry_pack_terms: terms } });
    using withoutTerms = servePublicApi({});
    for (const flags of [[], ["--json"]]) {
      const buyPack = (workspace: string) =>
        runDhw(["customer", "passes", "buy-pack", ...flags], { workspace });
      const [run, expected] = await Promise.all([
        buyPack(server.workspace),
        buyPack(withoutTerms.workspace),
      ]);
      expect(run.exitCode).toBe(0);
      expect(run.stdout).toBe(
        expected.stdout.replace(withoutTerms.workspace, server.workspace)
      );
      expect(run.stdout).toContain(`${server.workspace}${buyPackPath}`);
    }
  },
  dhwRunTimeout
);

test.each(["server/discover", "initialize", "tools/call"])(
  "buying a pack exits with the link soon after a Workspace never answers %s",
  async (held) => {
    using server = servePublicApi({ held });
    const running = runDhw(["customer", "passes", "buy-pack", "--json"], {
      workspace: server.workspace,
      publicApiTimeout: "1 second",
    });
    await server.heldReceived;
    const heldAt = performance.now();
    const run = await running;
    // Far below the minute the MCP client waits by itself.
    expect(performance.now() - heldAt).toBeLessThan(10_000);
    await server.heldClosed;
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout).url).toBe(
      `${server.workspace}${buyPackPath}`
    );
  },
  dhwRunTimeout
);

test(
  "the help, which an installed version can't update, quotes no pack figures",
  async () => {
    const run = await runDhw(["customer", "passes", "buy-pack", "--help"]);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain(buyPackInstruction);
    expect(run.stdout).not.toMatch(/CZK|Kč|months/);
  },
  dhwRunTimeout
);
