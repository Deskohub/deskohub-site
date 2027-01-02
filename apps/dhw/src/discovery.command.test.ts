import { describe, expect, test } from "bun:test";
import { dhwRunTimeout, runDhw } from "./testing/dhw-process";
import { servePublicApi } from "./testing/public-api-server";

const stackTracePattern = /\bat\s+(?:<anonymous>|\S+\s*\()/;
const timestampPattern = /^\[\d{2}:\d{2}:\d{2}\.\d{3}\]/m;
const stderrLines = (stderr: string) =>
  stderr.trim().split("\n").filter(Boolean);

describe("dhw customer discovery error reporting", () => {
  test.each([
    ["quote", "get_quote", "{}", "The family value is missing or invalid."],
    [
      "quote",
      "get_quote",
      '{"family":"cowork","tier":"open-space","date":"2020-01-01"}',
      "Choose a date from 2027-01-02 to 2027-07-02.",
    ],
    [
      "quote",
      "get_quote",
      '{"family":"cowork","date":"10.01.2027"}',
      "The date value is missing or invalid.",
    ],
    [
      "availability",
      "check_availability",
      '{"family":"cowork","date":"2020-01-01"}',
      "Choose a date from 2027-01-02 to 2027-07-02.",
    ],
    [
      "availability",
      "check_availability",
      '{"family":"cowork","date":"10.01.2027"}',
      "The date value is missing or invalid.",
    ],
    [
      "availability",
      "check_availability",
      '{"family":"cowork","date":"2027-01-10"}',
      "Cowork has 2 seats left on 2027-01-10.",
    ],
  ] as const)(
    "dhw customer %s prints the server's reason on stderr with empty stdout and no stack (%s)",
    async (command, expectedTool, input, serverMessage) => {
      using server = servePublicApi({
        onToolCall: () => ({
          isError: true,
          content: [{ type: "text", text: serverMessage }],
          structuredContent: {
            error: { code: "invalid_input", message: serverMessage },
          },
        }),
      });

      const run = await runDhw(["customer", command, "--input", input], {
        workspace: server.workspace,
      });

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(stderrLines(run.stderr)).toEqual([serverMessage]);
      expect(run.stderr).not.toMatch(stackTracePattern);
      expect(run.stderr).not.toMatch(timestampPattern);
      expect(server.calls).toEqual([expectedTool]);
      expect(run.egress).toEqual([]);
    },
    dhwRunTimeout
  );

  test(
    "passes locale through unchanged and prints non-Latin localized server reasons safely",
    async () => {
      const serverMessage = "Оберіть дату з 2027-01-02 до 2027-07-02.";
      using server = servePublicApi({
        onToolCall: () => ({
          isError: true,
          content: [{ type: "text", text: serverMessage }],
          structuredContent: {
            error: { code: "date_out_of_range", message: serverMessage },
          },
        }),
      });

      const run = await runDhw(
        [
          "customer",
          "availability",
          "--input",
          '{"family":"cowork","date":"2020-01-01","locale":"uk-UA"}',
        ],
        { workspace: server.workspace }
      );

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(stderrLines(run.stderr)).toEqual([serverMessage]);
      expect(server.callArgs).toEqual([
        {
          name: "check_availability",
          arguments: { family: "cowork", date: "2020-01-01", locale: "uk-UA" },
        },
      ]);
    },
    dhwRunTimeout
  );

  test.each([
    ["blank text", "   "],
    ["ANSI escape and CR", "fake\u001b[2K\rsecond line"],
    ["C1 control", "fake\u009b2K"],
    ["bidi override", "Choose \u202e05\u202c"],
    ["DEL", "fake\u007f"],
  ])(
    "rejects server error text containing %s instead of printing unsafe sequences",
    async (_, maliciousMessage) => {
      using server = servePublicApi({
        onToolCall: () => ({
          isError: true,
          content: [{ type: "text", text: maliciousMessage }],
          structuredContent: {
            error: { code: "invalid_input", message: maliciousMessage },
          },
        }),
      });

      const run = await runDhw(["customer", "quote"], {
        workspace: server.workspace,
      });

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(stderrLines(run.stderr)).toEqual(["The public request failed."]);
      expect(run.stderr).not.toContain("\u001b");
      expect(run.stderr).not.toContain("\u009b");
      expect(run.stderr).not.toContain("\u202e");
      expect(run.stderr).not.toContain("\u007f");
      expect(run.stderr).not.toContain("fake");
      expect(run.stderr).not.toMatch(stackTracePattern);
    },
    dhwRunTimeout
  );

  test(
    "blocks echoed request bodies, URLs, authorization headers, and server error codes in normal and debug output",
    async () => {
      const marker = "TESTSECRET_MARKER_42";
      const body = JSON.stringify({ entries: [{ memo: marker }] });
      let mode = "";
      const errorMessageFor = (args: unknown) => {
        if (mode === "echo") return JSON.stringify(args);
        if (mode === "url") {
          return `Visit https://example.invalid/admin/cli/approve?code=${marker}`;
        }
        if (mode === "header") return `Authorization: Basic ${marker}`;
        return "Choose a valid date.";
      };
      using server = servePublicApi({
        onToolCall: (_name, args) => ({
          isError: true,
          content: [],
          structuredContent: {
            error: {
              message: errorMessageFor(args),
              code: mode === "code" ? marker : "INVALID",
            },
          },
        }),
      });

      for (const debugFlag of [[], ["--log-level", "debug"]] as const) {
        mode = "echo";
        const echoRun = await runDhw(
          ["customer", "quote", "--input", body, ...debugFlag],
          { workspace: server.workspace }
        );
        expect(echoRun.exitCode).not.toBe(0);
        expect(echoRun.stdout).toBe("");
        expect(echoRun.stderr).not.toContain(marker);
        expect(echoRun.stderr).not.toContain(body);
        const echoLines = stderrLines(echoRun.stderr);
        expect(echoLines[0]).toBe("The public request failed.");
        expect(echoLines).toHaveLength(debugFlag.length === 0 ? 1 : 2);

        mode = "url";
        const urlRun = await runDhw(
          ["customer", "availability", ...debugFlag],
          {
            workspace: server.workspace,
          }
        );
        expect(urlRun.exitCode).not.toBe(0);
        expect(urlRun.stdout).toBe("");
        expect(urlRun.stderr).not.toContain(marker);
        const urlLines = stderrLines(urlRun.stderr);
        expect(urlLines[0]).toBe("The public request failed.");
        expect(urlLines).toHaveLength(debugFlag.length === 0 ? 1 : 2);

        mode = "header";
        const headerRun = await runDhw(
          ["customer", "availability", ...debugFlag],
          { workspace: server.workspace }
        );
        expect(headerRun.exitCode).not.toBe(0);
        expect(headerRun.stdout).toBe("");
        expect(headerRun.stderr).not.toContain(marker);
        const headerLines = stderrLines(headerRun.stderr);
        expect(headerLines[0]).toBe("The public request failed.");
        expect(headerLines).toHaveLength(debugFlag.length === 0 ? 1 : 2);

        mode = "code";
        const codeRun = await runDhw(["customer", "quote", ...debugFlag], {
          workspace: server.workspace,
        });
        expect(codeRun.exitCode).not.toBe(0);
        expect(codeRun.stdout).toBe("");
        expect(codeRun.stderr).not.toContain(marker);
        const codeLines = stderrLines(codeRun.stderr);
        expect(codeLines[0]).toBe("Choose a valid date.");
        expect(codeLines).toHaveLength(debugFlag.length === 0 ? 1 : 2);
      }
    },
    dhwRunTimeout
  );

  test(
    "reports a network failure plainly without presenting it as invalid input",
    async () => {
      const run = await runDhw(["customer", "quote"], {
        workspace: "http://127.0.0.1:9",
      });

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(stderrLines(run.stderr)).toEqual([
        "Could not reach the Workspace public API.",
      ]);
      expect(run.stderr.toLowerCase()).not.toContain("invalid");
      expect(run.stderr).not.toMatch(stackTracePattern);
      expect(run.stderr).not.toMatch(timestampPattern);
    },
    dhwRunTimeout
  );

  test(
    "reports an HTTP 503 failure plainly without presenting it as invalid input",
    async () => {
      using server = servePublicApi({ httpStatus: 503 });

      const run = await runDhw(["customer", "availability"], {
        workspace: server.workspace,
      });

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(stderrLines(run.stderr)).toEqual([
        "The Workspace public API returned HTTP 503.",
      ]);
      expect(run.stderr.toLowerCase()).not.toContain("invalid");
      expect(run.stderr).not.toMatch(stackTracePattern);
    },
    dhwRunTimeout
  );

  test(
    "enforces the public API time limit, closes the connection, and reports a timeout",
    async () => {
      using server = servePublicApi({ held: "tools/call" });
      const running = runDhw(["customer", "quote"], {
        workspace: server.workspace,
        publicApiTimeout: "1 second",
      });

      await server.heldReceived;
      const heldAt = performance.now();
      const run = await running;

      expect(performance.now() - heldAt).toBeLessThan(10_000);
      await server.heldClosed;
      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(stderrLines(run.stderr)).toEqual([
        "The Workspace public API request timed out.",
      ]);
      expect(run.stderr.toLowerCase()).not.toContain("invalid");
      expect(run.stderr).not.toMatch(stackTracePattern);
    },
    dhwRunTimeout
  );

  test(
    "rejects invalid --input JSON, duplicate --input, and positional body without echoing the body",
    async () => {
      const marker = "DO_NOT_ECHO_REQUEST_BODY_42";
      const body = JSON.stringify({ entries: [{ memo: marker }] });

      const badJson = await runDhw(
        ["customer", "quote", "--input", `{"secret":"${marker}"`],
        { workspace: "http://127.0.0.1:9" }
      );
      expect(badJson.exitCode).not.toBe(0);
      expect(badJson.stdout).toBe("");
      expect(stderrLines(badJson.stderr)).toEqual([
        "The --input value must be a JSON object.",
      ]);
      expect(badJson.stderr).not.toContain(marker);

      const duplicate = await runDhw(
        ["customer", "quote", "--input", body, "--input", body],
        { workspace: "http://127.0.0.1:9" }
      );
      expect(duplicate.exitCode).not.toBe(0);
      expect(duplicate.stdout).toBe("");
      expect(stderrLines(duplicate.stderr)).toEqual([
        "Invalid value for --input. Expected at most 1 value.",
        "Run 'dhw customer quote --help' for usage.",
      ]);
      expect(duplicate.stderr).not.toContain(marker);

      const positional = await runDhw(["customer", "quote", body], {
        workspace: "http://127.0.0.1:9",
      });
      expect(positional.exitCode).not.toBe(0);
      expect(positional.stdout).toBe("");
      expect(stderrLines(positional.stderr)).toEqual([
        "Unexpected argument.",
        "Run 'dhw customer quote --help' for usage.",
      ]);
      expect(positional.stderr).not.toContain(marker);

      const unknownWithInput = await runDhw(
        ["customer", "quote", `--input=${body}`, "--bogus"],
        { workspace: "http://127.0.0.1:9" }
      );
      expect(unknownWithInput.exitCode).not.toBe(0);
      expect(unknownWithInput.stdout).toBe("");
      expect(stderrLines(unknownWithInput.stderr)).toEqual([
        "Unknown option --bogus.",
        "Run 'dhw customer quote --help' for usage.",
      ]);
      expect(unknownWithInput.stderr).not.toContain(marker);
    },
    dhwRunTimeout
  );
});
