import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { productionOrigin } from "./config/dhw-config.service";
import { dhwFromSource, dhwRunTimeout, runDhw } from "./testing/dhw-process";
import { servePublicApi } from "./testing/public-api-server";

const servers: Array<Bun.Server<undefined>> = [];
const stackTracePattern = /\bat\s+(?:<anonymous>|\S+\s*\()/;
const timestampPattern = /^\[\d{2}:\d{2}:\d{2}\.\d{3}\]/m;
const stderrLines = (stderr: string) =>
  stderr.trim().split("\n").filter(Boolean);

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
    "keeps requested --help, --version, and group help without a subcommand on stdout with empty stderr",
    async () => {
      const workspace = startLocalWorkspace();

      for (const args of [["--help"], ["--version"], [], ["reservations"]]) {
        const run = await runDhw(args, {
          workspace: args[0]?.startsWith("--") ? undefined : workspace.base,
        });
        expect(run.exitCode).toBe(0);
        expect(run.stdout.length).toBeGreaterThan(0);
        expect(run.stderr).toBe("");
      }
    },
    dhwRunTimeout
  );

  test.each([
    {
      name: "missing DHW_BASE",
      args: ["overview", "--json"],
      withWorkspace: false,
      expectedLines: 1,
      stderrMatch: /This dhw build has no default Workspace/,
      expectedRequests: [],
    },
    {
      name: "signed-out --json command",
      args: ["overview", "--json"],
      withWorkspace: true,
      expectedLines: 1,
      stderrMatch: /Run dhw auth/,
      expectedRequests: [],
    },
    {
      name: "HTTP 503 on api info --json",
      args: ["api", "info", "--json"],
      withWorkspace: true,
      expectedLines: 1,
      stderrMatch: /HTTP 503/,
      expectedRequests: ["/api/v1/cli/info"],
    },
    {
      name: "unknown flag",
      args: ["reservations", "list", "--json", "--bogus"],
      withWorkspace: true,
      expectedLines: 2,
      stderrMatch:
        /--bogus[\s\S]*Run 'dhw reservations list --help' for usage\./,
      expectedRequests: [],
    },
    {
      name: "bad date on --date",
      args: ["bookings", "list", "--date", "yesterday"],
      withWorkspace: true,
      expectedLines: 2,
      stderrMatch:
        /YYYY-MM-DD[\s\S]*Run 'dhw bookings list --help' for usage\./,
      expectedRequests: [],
    },
    {
      name: "bad date on --from",
      args: ["orders", "list", "--from", "yesterday"],
      withWorkspace: true,
      expectedLines: 2,
      stderrMatch: /YYYY-MM-DD[\s\S]*Run 'dhw orders list --help' for usage\./,
      expectedRequests: [],
    },
    {
      name: "bad date on --to",
      args: ["operations", "list", "--to", "yesterday"],
      withWorkspace: true,
      expectedLines: 2,
      stderrMatch:
        /YYYY-MM-DD[\s\S]*Run 'dhw operations list --help' for usage\./,
      expectedRequests: [],
    },
    {
      name: "bad date on --paid-on",
      args: [
        "invoices",
        "mark-paid",
        "01980000-0000-7000-8000-000000000003",
        "--paid-on",
        "yesterday",
      ],
      withWorkspace: true,
      expectedLines: 2,
      stderrMatch:
        /YYYY-MM-DD[\s\S]*Run 'dhw invoices mark-paid --help' for usage\./,
      expectedRequests: [],
    },
    {
      name: "valid leap date reaches sign-in",
      args: ["orders", "list", "--from", "2028-02-29"],
      withWorkspace: true,
      expectedLines: 1,
      stderrMatch: /Run dhw auth/,
      expectedRequests: [],
    },
  ])(
    "reports $name on stderr with empty stdout and expected line count",
    async ({
      args,
      withWorkspace,
      expectedLines,
      stderrMatch,
      expectedRequests,
    }) => {
      const workspace = startLocalWorkspace();
      const run = await runDhw(args, {
        workspace: withWorkspace ? workspace.base : undefined,
      });

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(stderrLines(run.stderr)).toHaveLength(expectedLines);
      expect(run.stderr).toMatch(stderrMatch);
      expect(run.stderr).not.toContain("<filter>");
      expect(run.stderr).not.toMatch(stackTracePattern);
      expect(run.stderr).not.toMatch(timestampPattern);
      expect(workspace.requests).toEqual([...expectedRequests]);
      expect(run.egress).toEqual([]);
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
      expect(stderrLines(run.stderr)).toHaveLength(1);
      expect(run.stderr).toContain("credential store is unavailable");
      expect(workspace.requests).toEqual([]);
    },
    dhwRunTimeout
  );

  test(
    "keeps custom header secrets, grant code, and verifier out of error and --log-level debug output",
    async () => {
      const secretHeader = "SECRET_BYPASS_TOKEN_999";
      const secretGrant = `grant_secret_${"g".repeat(30)}`;
      const authCode = `code_secret_${"c".repeat(31)}`;
      const realGrantRejectedMessage =
        "The CLI authentication grant is invalid or has expired.";
      const authPaths: Array<string> = [];
      let receivedVerifier: string | undefined;

      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request) => {
          const { pathname } = new URL(request.url);
          if (pathname === "/api/v1/cli/auth") {
            authPaths.push(pathname);
            return Response.json(
              {
                code: authCode,
                approvalPath: `/admin/cli/authenticate?code=${authCode}`,
                expiresAt: "2030-01-01T00:00:00.000Z",
              },
              { status: 201 }
            );
          }
          if (pathname === "/api/v1/cli/status") {
            authPaths.push(pathname);
            return Response.json({
              authStatus: "approved",
              grantToken: secretGrant,
              expiresAt: "2030-01-01T00:00:00.000Z",
            });
          }
          if (pathname === "/api/v1/cli/grant") {
            authPaths.push(pathname);
            const body: unknown = await request.json();
            if (
              typeof body === "object" &&
              body !== null &&
              "verifier" in body &&
              typeof body.verifier === "string"
            ) {
              receivedVerifier = body.verifier;
            }
            return Response.json(
              {
                _tag: "CliGrantRejected",
                message: realGrantRejectedMessage,
              },
              { status: 401 }
            );
          }
          return new Response(null, { status: 503 });
        },
      });
      servers.push(server);

      const apiRun = await runDhw(["api", "info", "--log-level", "debug"], {
        workspace: server.url.origin,
        requestHeaders: JSON.stringify({ "x-custom-secret": secretHeader }),
      });
      expect(apiRun.exitCode).not.toBe(0);
      expect(apiRun.stdout).toBe("");
      expect(apiRun.stderr).toContain("DEBUG");
      expect(apiRun.stderr).toContain(
        `GET ${server.url.origin}/api/v1/cli/info status=503`
      );
      expect(apiRun.stderr).not.toContain(secretHeader);

      const authRun = await runDhw(["auth", "--json", "--log-level", "debug"], {
        workspace: server.url.origin,
        requestHeaders: JSON.stringify({ "x-custom-secret": secretHeader }),
      });
      expect(authPaths).toEqual([
        "/api/v1/cli/auth",
        "/api/v1/cli/status",
        "/api/v1/cli/grant",
      ]);
      expect(receivedVerifier).toBeDefined();
      expect(authRun.exitCode).not.toBe(0);
      expect(authRun.stdout).toBe("");
      expect(authRun.stderr).toContain(realGrantRejectedMessage);
      expect(authRun.stderr).toContain("DEBUG");
      expect(authRun.stderr).toContain("CliGrantRejected");
      expect(authRun.stderr).not.toContain(secretGrant);
      expect(authRun.stderr).not.toContain(receivedVerifier!);
      expect(authRun.stderr).not.toContain(secretHeader);

      const badConfigRun = await runDhw(["overview", "--log-level", "debug"], {
        workspace: server.url.origin,
        requestHeaders: `{"x-custom-secret":"${secretHeader}"`,
      });
      expect(badConfigRun.exitCode).not.toBe(0);
      expect(badConfigRun.stdout).toBe("");
      expect(badConfigRun.stderr).toContain("DhwConfigError");
      expect(badConfigRun.stderr).not.toContain(secretHeader);
    },
    dhwRunTimeout
  );

  test(
    "reports both an expected server failure and a promoted cleanup defect without leaking the defect message",
    async () => {
      const secretDefect = "SECRET_CLOSE_DEFECT_777";
      const dir = mkdtempSync(join(tmpdir(), "dhw-cleanup-defect-"));
      const preloadPath = join(dir, "preload.ts");
      const transportModule = import.meta.resolve(
        "@modelcontextprotocol/client"
      );
      writeFileSync(
        preloadPath,
        [
          `import { StreamableHTTPClientTransport as Transport } from ${JSON.stringify(transportModule)};`,
          "const originalClose = Transport.prototype.close;",
          `Transport.prototype.close = async function () { await originalClose.call(this); throw new TypeError(${JSON.stringify(secretDefect)}); };`,
        ].join("\n")
      );
      const executable = [
        ...dhwFromSource.slice(0, -1),
        "--preload",
        preloadPath,
        dhwFromSource.at(-1)!,
      ];

      try {
        using api = servePublicApi({
          onToolCall: () => ({
            isError: true,
            content: [{ type: "text", text: "Choose a valid date." }],
          }),
        });

        const mixed = await runDhw(
          ["customer", "quote", "--log-level", "debug"],
          { workspace: api.workspace, executable }
        );
        expect(mixed.exitCode).not.toBe(0);
        expect(mixed.stdout).toBe("");
        expect(mixed.stderr).not.toContain(secretDefect);
        const mixedLines = stderrLines(mixed.stderr);
        expect(mixedLines[0]).toBe("Choose a valid date.");
        expect(mixedLines[1]).toBe(
          "dhw also hit an internal error (TypeError). Re-run with --log-level debug for details."
        );
        const mixedDebug = mixedLines.slice(2).join("\n");
        expect(mixedDebug).toContain(
          "Failure: PublicApiToolError operation=quote"
        );
        expect(mixedDebug).toContain("Defect: TypeError");
        expect(mixedDebug).toMatch(/\bat\s+/);

        const pure = await runDhw(["customer", "quote", "--schema"], {
          workspace: api.workspace,
          executable,
        });
        expect(pure.exitCode).not.toBe(0);
        expect(pure.stdout).toBe("");
        expect(stderrLines(pure.stderr)).toEqual([
          "dhw hit an internal error (TypeError). Re-run with --log-level debug for details.",
        ]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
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
