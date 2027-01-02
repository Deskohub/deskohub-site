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
    "fails closed without a selected Workspace on stderr with empty stdout",
    async () => {
      const run = await runDhw(["overview", "--json"]);

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(stderrLines(run.stderr)).toHaveLength(1);
      expect(run.stderr).toContain("This dhw build has no default Workspace");
      expect(run.stderr).not.toMatch(stackTracePattern);
      expect(run.stderr).not.toMatch(timestampPattern);
      expect(run.egress).toEqual([]);
    },
    dhwRunTimeout
  );

  test(
    "keeps requested --help and group help without a subcommand on stdout with empty stderr",
    async () => {
      const workspace = startLocalWorkspace();
      const help = await runDhw(["--help"]);
      expect(help.exitCode).toBe(0);
      expect(help.stdout).toContain("Deskohub Workspace administration");
      expect(help.stderr).toBe("");

      const empty = await runDhw([], { workspace: workspace.base });
      expect(empty.exitCode).toBe(0);
      expect(empty.stdout).toContain("USAGE");
      expect(empty.stderr).toBe("");

      const group = await runDhw(["reservations"], {
        workspace: workspace.base,
      });
      expect(group.exitCode).toBe(0);
      expect(group.stdout).toContain("USAGE");
      expect(group.stderr).toBe("");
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
      expect(stderrLines(run.stderr)).toEqual([
        "The CLI API request failed with HTTP 503.",
      ]);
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
      expect(stderrLines(run.stderr)).toEqual([
        "Run dhw auth before using administration commands.",
      ]);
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
      expect(stderrLines(run.stderr)).toHaveLength(1);
      expect(run.stderr).toContain("credential store is unavailable");
      expect(run.stderr).not.toMatch(stackTracePattern);
      expect(workspace.requests).toEqual([]);
    },
    dhwRunTimeout
  );

  test(
    "prints one error line and one --help pointer on stderr for unknown flags without echoing values",
    async () => {
      const workspace = startLocalWorkspace();

      const run = await runDhw(["reservations", "list", "--json", "--bogus"], {
        workspace: workspace.base,
      });

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(stderrLines(run.stderr)).toEqual([
        "Unknown option --bogus.",
        "Run 'dhw reservations list --help' for usage.",
      ]);
      expect(workspace.requests).toEqual([]);
    },
    dhwRunTimeout
  );

  test(
    "includes allowlisted debug metadata on stderr with --log-level debug without leaking header secrets",
    async () => {
      const workspace = startLocalWorkspace();
      const secretHeader = "SECRET_BYPASS_TOKEN_999";

      const apiRun = await runDhw(["api", "info", "--log-level", "debug"], {
        workspace: workspace.base,
        requestHeaders: JSON.stringify({ "x-custom-secret": secretHeader }),
      });

      expect(apiRun.exitCode).not.toBe(0);
      expect(apiRun.stdout).toBe("");
      const apiLines = stderrLines(apiRun.stderr);
      expect(apiLines).toHaveLength(2);
      expect(apiLines[0]).toBe("The CLI API request failed with HTTP 503.");
      expect(apiLines[1]).toContain("DEBUG");
      expect(apiLines[1]).toContain(
        `GET ${workspace.base}/api/v1/cli/info status=503`
      );
      expect(apiLines[1]).toContain("HttpClientError(");
      expect(apiRun.stderr).not.toContain(secretHeader);

      const badConfigRun = await runDhw(["overview", "--log-level", "debug"], {
        workspace: workspace.base,
        requestHeaders: `{"x-custom-secret":"${secretHeader}"`,
      });

      expect(badConfigRun.exitCode).not.toBe(0);
      expect(badConfigRun.stdout).toBe("");
      const configLines = stderrLines(badConfigRun.stderr);
      expect(configLines).toHaveLength(2);
      expect(configLines[0]).toBe(
        "DHW_REQUEST_HEADERS must be a JSON object of string header values."
      );
      expect(configLines[1]).toContain("DhwConfigError");
      expect(badConfigRun.stderr).not.toContain(secretHeader);
    },
    dhwRunTimeout
  );

  test(
    "accepts a valid leap date past argument parsing and reaches authentication",
    async () => {
      const workspace = startLocalWorkspace();

      const run = await runDhw(["orders", "list", "--from", "2028-02-29"], {
        workspace: workspace.base,
      });

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(stderrLines(run.stderr)).toEqual([
        "Run dhw auth before using administration commands.",
      ]);
      expect(workspace.requests).toEqual([]);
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
      "dhw invoices mark-paid --help",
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
      "dhw invoices cancel --help",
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
      "dhw invoices credit --help",
    ],
    [
      "bookings list --date",
      ["bookings", "list", "--date", "yesterday"],
      "dhw bookings list --help",
    ],
    [
      "reservations list --date",
      ["reservations", "list", "--date", "yesterday"],
      "dhw reservations list --help",
    ],
    [
      "orders list --from",
      ["orders", "list", "--from", "yesterday"],
      "dhw orders list --help",
    ],
    [
      "orders list --to",
      ["orders", "list", "--to", "yesterday"],
      "dhw orders list --help",
    ],
    [
      "operations list --from",
      ["operations", "list", "--from", "yesterday"],
      "dhw operations list --help",
    ],
    [
      "operations list --to",
      ["operations", "list", "--to", "yesterday"],
      "dhw operations list --help",
    ],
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
      "dhw codes create existing --help",
    ],
  ] as const)(
    "rejects bad date on %s before sign-in or requests in two stderr lines naming YYYY-MM-DD",
    async (_, args, expectedHelp) => {
      const workspace = startLocalWorkspace();

      const run = await runDhw(args, { workspace: workspace.base });

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      const lines = stderrLines(run.stderr);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain("YYYY-MM-DD");
      expect(lines[0]).not.toContain("yesterday");
      expect(lines[0]).not.toContain("<filter>");
      expect(lines[1]).toBe(`Run '${expectedHelp}' for usage.`);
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
    "blocks a staff API error that echoes a held process secret header value",
    async () => {
      const secretHeader = "HELD_BYPASS_SECRET_888";
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () =>
          Response.json(
            {
              _tag: "CliServiceUnavailable",
              message: `Upstream rejected header ${secretHeader}`,
            },
            { status: 503 }
          ),
      });
      servers.push(server);

      for (const debugFlag of [[], ["--log-level", "debug"]] as const) {
        const run = await runDhw(["auth", ...debugFlag], {
          workspace: server.url.origin,
          requestHeaders: JSON.stringify({ "x-custom-secret": secretHeader }),
        });

        expect(run.exitCode).not.toBe(0);
        expect(run.stdout).toBe("");
        expect(run.stderr).not.toContain(secretHeader);
        const lines = stderrLines(run.stderr);
        expect(lines[0]).toBe("The server rejected the request.");
        expect(lines).toHaveLength(debugFlag.length === 0 ? 1 : 2);
      }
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
          {
            workspace: api.workspace,
            executable,
          }
        );
        expect(mixed.exitCode).not.toBe(0);
        expect(mixed.stdout).toBe("");
        expect(mixed.stderr).not.toContain(secretDefect);
        const mixedLines = stderrLines(mixed.stderr);
        expect(mixedLines[0]).toBe("Choose a valid date.");
        expect(mixedLines[0]?.toLowerCase()).not.toContain("unexpected");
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
        expect(pure.stderr).not.toContain(secretDefect);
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
    "refuses to select the production Workspace",
    async () => {
      await expect(
        runDhw(["version"], { workspace: productionOrigin.origin })
      ).rejects.toThrow("never select the production Workspace");
    },
    dhwRunTimeout
  );
});
