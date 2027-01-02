import { describe, expect, test } from "bun:test";
import { CliMutationRejected } from "@deskohub/workspace-admin-api";
import {
  Cause,
  Console,
  Data,
  Effect,
  Exit,
  Layer,
  Logger,
  References,
} from "effect";
import { CliError } from "effect/cli";
import {
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import {
  formatDebugCause,
  formatFailureLine,
  redactSecrets,
  reportFailureCause,
} from "./error-reporting";
import { PublicApiToolError } from "./public-api";

class SampleTaggedError extends Data.TaggedError("SampleTaggedError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const causeOf = (effect: Effect.Effect<never, unknown>) => {
  const exit = Effect.runSyncExit(effect);
  if (Exit.isSuccess(exit)) {
    throw new Error("Expected failure exit");
  }
  return exit.cause;
};

describe("error reporting", () => {
  test("formats expected tagged errors as one readable line without timestamp or stack", () => {
    const cause = causeOf(
      Effect.fail(
        new SampleTaggedError({
          message: "First line\nSecond line",
        })
      )
    );
    const line = formatFailureLine(cause);

    expect(line).toBe("First line Second line");
    expect(line).not.toContain("\n");
    expect(line).not.toMatch(/\bat\s+\S+/);
  });

  test("rejects control characters and blank text from server-originating errors", () => {
    const controlCause = causeOf(
      Effect.fail(
        new CliMutationRejected({
          message: "bad\u001b[2K\rline\u009b2K",
        })
      )
    );
    const blankCause = causeOf(
      Effect.fail(new PublicApiToolError({ message: "   " }))
    );

    const controlLine = formatFailureLine(controlCause);
    expect(controlLine).not.toContain("\u001b");
    expect(controlLine).not.toContain("\u009b");
    expect(controlLine).not.toContain("bad");
    expect(formatFailureLine(blankCause).length).toBeGreaterThan(0);
  });

  test("reports unexpected defects instead of hiding them", () => {
    const cause = causeOf(Effect.die(new TypeError("cannot read property x")));
    const line = formatFailureLine(cause);

    expect(line).toContain("cannot read property x");
    expect(line).not.toContain("\n");
    expect(line).not.toContain("at <anonymous>");
  });

  test("redacts tokens, authorization headers, sign-in links, and HTTP request secrets", () => {
    const secretToken = "tok_super_secret_987654321";
    const secretHeader = "bypass_secret_value_555";
    const secretBody = "secret_request_body_payload";
    const signInLink =
      "https://workspace.example.test/admin/cli/authenticate?code=secret-code-123";

    const redacted = redactSecrets(
      `Authorization: Bearer ${secretToken} link ${signInLink}`
    );
    expect(redacted).not.toContain(secretToken);
    expect(redacted).not.toContain("secret-code-123");

    const request = HttpClientRequest.post(
      "https://workspace.example.test/api/v1/cli/overview?code=secret-query"
    ).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${secretToken}`),
      HttpClientRequest.setHeader("x-custom-secret", secretHeader),
      HttpClientRequest.bodyText(secretBody)
    );
    const response = HttpClientResponse.fromWeb(
      request,
      new Response("internal failure details", { status: 502 })
    );
    const httpError = new HttpClientError.HttpClientError({
      reason: new HttpClientError.StatusCodeError({
        request,
        response,
      }),
    });
    const cause = causeOf(Effect.fail(httpError));

    const line = formatFailureLine(cause);
    const debug = formatDebugCause(cause);

    for (const output of [line, debug]) {
      expect(output).not.toContain(secretToken);
      expect(output).not.toContain(secretHeader);
      expect(output).not.toContain(secretBody);
      expect(output).not.toContain("secret-query");
      expect(output).not.toContain("internal failure details");
    }
    expect(line).toContain("502");
    expect(debug).toContain("StatusCodeError");
    expect(debug).toContain("status=502");
  });

  test("writes only one stderr line at default level and adds debug cause at Debug level", async () => {
    const runReport = async (
      cause: Cause.Cause<unknown>,
      level: "Info" | "Debug"
    ) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const layer = Layer.mergeAll(
        Layer.succeed(Console.Console, {
          ...globalThis.console,
          log: (...parts: ReadonlyArray<unknown>) => {
            stdout.push(parts.join(" "));
          },
          error: (...parts: ReadonlyArray<unknown>) => {
            stderr.push(parts.join(" "));
          },
        } satisfies Console.Console),
        Layer.succeed(Logger.LogToStderr, true),
        Layer.succeed(References.MinimumLogLevel, level)
      );
      await reportFailureCause(cause).pipe(
        Effect.provide(layer),
        Effect.runPromise
      );
      return { stdout, stderr };
    };

    const failCause = causeOf(
      Effect.fail(
        new SampleTaggedError({
          message: "Session expired.",
          cause: new Error("token missing"),
        })
      )
    );

    const normal = await runReport(failCause, "Info");
    expect(normal.stdout).toEqual([]);
    expect(normal.stderr).toEqual(["Session expired."]);

    const debug = await runReport(failCause, "Debug");
    expect(debug.stdout).toEqual([]);
    expect(debug.stderr[0]).toBe("Session expired.");
    expect(debug.stderr.slice(1).join("\n")).toContain("SampleTaggedError");
    expect(debug.stderr.slice(1).join("\n")).toContain("token missing");

    const showHelp = await runReport(
      causeOf(
        Effect.fail(new CliError.ShowHelp({ commandPath: ["dhw"], errors: [] }))
      ),
      "Debug"
    );
    expect(showHelp.stdout).toEqual([]);
    expect(showHelp.stderr).toEqual([]);

    const interrupted = await runReport(Cause.interrupt(1), "Debug");
    expect(interrupted.stdout).toEqual([]);
    expect(interrupted.stderr).toEqual([]);
  });
});
