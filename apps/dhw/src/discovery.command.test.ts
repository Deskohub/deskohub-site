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
      "availability",
      "check_availability",
      '{"family":"cowork","date":"10.01.2027"}',
      "The date value is missing or invalid.",
    ],
    [
      "availability",
      "check_availability",
      '{"family":"cowork","date":"2020-01-01","locale":"uk-UA"}',
      "Оберіть дату з 2027-01-02 до 2027-07-02.",
    ],
  ] as const)(
    "dhw customer %s prints the server's reason on stderr with empty stdout (%s)",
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
    "falls back when the server returns unsafe control characters or blank text",
    async () => {
      using server = servePublicApi({
        onToolCall: () => ({
          isError: true,
          content: [{ type: "text", text: "fake\u001b[2K\rline\u202e" }],
          structuredContent: {
            error: {
              code: "invalid_input",
              message: "fake\u001b[2K\rline\u202e",
            },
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
      expect(run.stderr).not.toContain("\u202e");
    },
    dhwRunTimeout
  );

  test(
    "reports network failure, HTTP 503, timeout, and invalid --input JSON cleanly on stderr",
    async () => {
      const network = await runDhw(["customer", "quote"], {
        workspace: "http://127.0.0.1:9",
      });
      expect(network.exitCode).not.toBe(0);
      expect(network.stdout).toBe("");
      expect(stderrLines(network.stderr)).toEqual([
        "Could not reach the Workspace public API.",
      ]);
      expect(network.stderr.toLowerCase()).not.toContain("invalid");

      using unavailable = servePublicApi({ httpStatus: 503 });
      const http503 = await runDhw(["customer", "availability"], {
        workspace: unavailable.workspace,
      });
      expect(http503.exitCode).not.toBe(0);
      expect(http503.stdout).toBe("");
      expect(stderrLines(http503.stderr)).toEqual([
        "The Workspace public API returned HTTP 503.",
      ]);

      using slow = servePublicApi({ held: "tools/call" });
      const running = runDhw(["customer", "quote"], {
        workspace: slow.workspace,
        publicApiTimeout: "1 second",
      });
      await slow.heldReceived;
      const timedOut = await running;
      await slow.heldClosed;
      expect(timedOut.exitCode).not.toBe(0);
      expect(timedOut.stdout).toBe("");
      expect(stderrLines(timedOut.stderr)).toEqual([
        "The Workspace public API request timed out.",
      ]);

      const badJson = await runDhw(["customer", "quote", "--input", "{"], {
        workspace: "http://127.0.0.1:9",
      });
      expect(badJson.exitCode).not.toBe(0);
      expect(badJson.stdout).toBe("");
      expect(stderrLines(badJson.stderr)).toEqual([
        "The --input value must be a JSON object.",
      ]);
    },
    dhwRunTimeout
  );
});
