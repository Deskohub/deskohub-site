import { describe, expect, test } from "bun:test";
import { dhwRunTimeout, runDhw } from "./testing/dhw-process";
import { servePublicApi } from "./testing/public-api-server";

const stackTracePattern = /\bat\s+(?:<anonymous>|\S+\s*\()/;
const timestampPattern = /^\[\d{2}:\d{2}:\d{2}\.\d{3}\]/m;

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
      expect(run.stderr.trim()).toBe(serverMessage);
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
      expect(run.stderr.trim()).toBe(serverMessage);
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
      expect(run.stderr.trim().length).toBeGreaterThan(0);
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
    "reports a network failure plainly without presenting it as invalid input",
    async () => {
      const run = await runDhw(["customer", "quote"], {
        workspace: "http://127.0.0.1:9",
      });

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(run.stderr.trim().length).toBeGreaterThan(0);
      expect(run.stderr.trim().split("\n")).toHaveLength(1);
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
      expect(run.stderr).toContain("503");
      expect(run.stderr.trim().split("\n")).toHaveLength(1);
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
      expect(run.stderr.trim().split("\n")).toHaveLength(1);
      expect(run.stderr.toLowerCase()).toMatch(/timed? ?out/);
      expect(run.stderr.toLowerCase()).not.toContain("invalid");
      expect(run.stderr).not.toMatch(stackTracePattern);
    },
    dhwRunTimeout
  );

  test(
    "rejects invalid --input JSON cleanly on stderr without echoing the input body",
    async () => {
      const secretBody = "DO_NOT_ECHO_REQUEST_BODY_42";
      const run = await runDhw(
        ["customer", "quote", "--input", `{"secret":"${secretBody}"`],
        { workspace: "http://127.0.0.1:9" }
      );

      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(run.stderr.trim().split("\n")).toHaveLength(1);
      expect(run.stderr).not.toContain(secretBody);
      expect(run.stderr).not.toMatch(stackTracePattern);
    },
    dhwRunTimeout
  );
});
