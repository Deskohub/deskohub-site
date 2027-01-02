import { afterEach, describe, expect, test } from "bun:test";
import { productionOrigin } from "./config/dhw-config.service";
import { dhwRunTimeout, runDhw } from "./testing/dhw-process";

const servers: Array<Bun.Server<undefined>> = [];
const stackTracePattern = /\bat\s+(?:<anonymous>|\S+\s*\()/;
const timestampPattern = /^\[\d{2}:\d{2}:\d{2}\.\d{3}\]/m;

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

const startLocalWorkspace = () => {
  const requests: Array<string> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      requests.push(new URL(request.url).pathname);
      return new Response(null, { status: 503 });
    },
  });
  servers.push(server);
  return { base: server.url.origin, requests };
};

describe("dhw run from source", () => {
  test(
    "fails closed without a selected Workspace on stderr with empty stdout",
    async () => {
      const run = await runDhw(["overview", "--json"]);

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("This dhw build has no default Workspace");
      expect(run.stderr.trim().split("\n")).toHaveLength(1);
      expect(run.stderr).not.toMatch(stackTracePattern);
      expect(run.stderr).not.toMatch(timestampPattern);
      expect(run.egress).toEqual([]);
    },
    dhwRunTimeout
  );

  test(
    "prints help on stdout without a selected Workspace and leaves stderr empty",
    async () => {
      const run = await runDhw(["--help"]);

      expect(run.exitCode).toBe(0);
      expect(run.stdout).toContain("Deskohub Workspace administration");
      expect(run.stderr).toBe("");
    },
    dhwRunTimeout
  );

  test(
    "talks only to the selected Workspace and keeps failure output off stdout",
    async () => {
      const workspace = startLocalWorkspace();

      const run = await runDhw(["api", "info", "--json"], {
        workspace: workspace.base,
      });

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(run.stderr.trim().split("\n")).toHaveLength(1);
      expect(run.stderr).not.toMatch(stackTracePattern);
      expect(workspace.requests).toEqual(["/api/v1/cli/info"]);
      expect(run.egress).toEqual([]);
    },
    dhwRunTimeout
  );

  test(
    "reads credentials from the process-local store",
    async () => {
      const workspace = startLocalWorkspace();

      const run = await runDhw(["overview", "--json"], {
        workspace: workspace.base,
      });

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("Run dhw auth");
      expect(run.stderr.trim().split("\n")).toHaveLength(1);
      expect(run.stderr).not.toMatch(stackTracePattern);
      expect(run.stderr).not.toMatch(timestampPattern);
      expect(workspace.requests).toEqual([]);
    },
    dhwRunTimeout
  );

  test(
    "cannot reach the operating-system credential store",
    async () => {
      const workspace = startLocalWorkspace();

      const run = await runDhw(["overview", "--json"], {
        workspace: workspace.base,
        credentialStore: "system",
      });

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("credential store is unavailable");
      expect(run.stderr.trim().split("\n")).toHaveLength(1);
      expect(run.stderr).not.toMatch(stackTracePattern);
      expect(workspace.requests).toEqual([]);
    },
    dhwRunTimeout
  );

  test(
    "routes error help to stderr and keeps stdout empty for unknown flags",
    async () => {
      const workspace = startLocalWorkspace();

      const run = await runDhw(["reservations", "list", "--json", "--bogus"], {
        workspace: workspace.base,
      });

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("--bogus");
      expect(run.stderr).toContain("USAGE");
      expect(workspace.requests).toEqual([]);
    },
    dhwRunTimeout
  );

  test(
    "includes debug causes on stderr with --log-level debug without leaking header secrets",
    async () => {
      const workspace = startLocalWorkspace();
      const secretHeader = "SECRET_BYPASS_TOKEN_999";

      const apiRun = await runDhw(["api", "info", "--log-level", "debug"], {
        workspace: workspace.base,
        requestHeaders: JSON.stringify({ "x-custom-secret": secretHeader }),
      });

      expect(apiRun.exitCode).not.toBe(0);
      expect(apiRun.stdout).toBe("");
      expect(apiRun.stderr).toContain("DEBUG");
      expect(apiRun.stderr).toContain("HttpClientError");
      expect(apiRun.stderr).not.toContain(secretHeader);

      const badConfigRun = await runDhw(["overview", "--log-level", "debug"], {
        workspace: workspace.base,
        requestHeaders: `{"x-custom-secret":"${secretHeader}"`,
      });

      expect(badConfigRun.exitCode).not.toBe(0);
      expect(badConfigRun.stdout).toBe("");
      expect(badConfigRun.stderr).toContain("DEBUG");
      expect(badConfigRun.stderr).not.toContain(secretHeader);
    },
    dhwRunTimeout
  );

  test.each([
    [
      "invoices mark-paid --paid-on",
      [
        "invoices",
        "mark-paid",
        "01980000-0000-7000-8000-000000000003",
        "--paid-on",
        "yesterday",
      ],
    ],
    [
      "invoices cancel --event-date",
      [
        "invoices",
        "cancel",
        "01980000-0000-7000-8000-000000000003",
        "--event-date",
        "yesterday",
      ],
    ],
    [
      "invoices credit --event-date",
      [
        "invoices",
        "credit",
        "01980000-0000-7000-8000-000000000003",
        "--amount",
        "100.00",
        "--event-date",
        "yesterday",
      ],
    ],
    ["bookings list --date", ["bookings", "list", "--date", "yesterday"]],
    [
      "reservations list --date",
      ["reservations", "list", "--date", "yesterday"],
    ],
    ["orders list --from", ["orders", "list", "--from", "yesterday"]],
    ["orders list --to", ["orders", "list", "--to", "yesterday"]],
    ["operations list --from", ["operations", "list", "--from", "yesterday"]],
    ["operations list --to", ["operations", "list", "--to", "yesterday"]],
    [
      "codes create --service-date-from",
      [
        "codes",
        "create",
        "existing",
        "SUMMER10",
        "01980000-0000-7000-8000-000000000004",
        "--service-date-from",
        "yesterday",
      ],
    ],
  ] as const)(
    "rejects bad date on %s before sign-in or requests, naming YYYY-MM-DD",
    async (_, args) => {
      const workspace = startLocalWorkspace();

      const run = await runDhw(args, { workspace: workspace.base });

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("YYYY-MM-DD");
      expect(run.stderr).not.toContain("<filter>");
      expect(run.stderr).not.toContain("Run dhw auth");
      expect(workspace.requests).toEqual([]);
    },
    dhwRunTimeout
  );

  test(
    "routes requests beyond localhost to the egress trap",
    async () => {
      const previous = {
        https_proxy: process.env.https_proxy,
        no_proxy: process.env.no_proxy,
      };
      Object.assign(process.env, { https_proxy: "", no_proxy: "*" });

      try {
        const run = await runDhw(["api", "info", "--json"], {
          workspace: "https://workspace.example.test",
        });

        expect(run.exitCode).not.toBe(0);
        expect(run.stdout).toBe("");
        expect(run.egress).toEqual([
          "CONNECT workspace.example.test:443 HTTP/1.1",
        ]);
      } finally {
        for (const [name, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    },
    dhwRunTimeout
  );

  test(
    "refuses to select the production Workspace",
    async () => {
      await expect(
        runDhw(["version"], { workspace: productionOrigin.origin })
      ).rejects.toThrow("never select the production Workspace");
    },
    dhwRunTimeout
  );
});
