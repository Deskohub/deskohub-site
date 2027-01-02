import { describe, expect, test } from "bun:test";
import {
  CliAccessToken,
  CliAuthenticationCode,
  CliAuthenticationVerifier,
  CliGrantToken,
  CliMutationRejected,
  CliMutationUncertain,
} from "@deskohub/workspace-admin-api";
import {
  Cause,
  Console,
  Effect,
  Exit,
  Layer,
  Logger,
  Redacted,
  References,
  Schema,
} from "effect";
import { CliError } from "effect/cli";
import {
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { WorkspaceAdminApiClient } from "./api/workspace-admin-api-client.service";
import {
  AuthenticationRequiredError,
  InvalidMutationInputError,
} from "./command-runtime";
import { DhwConfig } from "./config/dhw-config.service";
import {
  formatDebugCause,
  formatFailureLines,
  reportFailureCause,
} from "./error-reporting";
import { PublicApiToolError } from "./public-api";

const causeOf = (effect: Effect.Effect<unknown, unknown>) => {
  const exit = Effect.runSyncExit(effect);
  if (Exit.isSuccess(exit)) throw new Error("Expected failure exit");
  return exit.cause;
};

describe("error reporting", () => {
  test("prints dhw-owned errors as one readable line and foreign errors as fixed text", () => {
    expect(
      formatFailureLines(
        causeOf(
          Effect.fail(
            new InvalidMutationInputError({
              message: 'The filter is invalid:\n["count"]: got "seven"',
            })
          )
        )
      )
    ).toEqual(['The filter is invalid: ["count"]: got "seven"']);

    const foreignCause = Cause.fail(
      new Error("foreign details", {
        cause: new Error("nested internal message"),
      })
    );
    expect(formatFailureLines(foreignCause)).toEqual(["Command failed."]);
    expect(formatDebugCause(foreignCause)).toBe("Failure: Error cause=Error");

    const schemaCause = causeOf(
      Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.Finite }), {
        reportInput: true,
      })({ id: "secret-server-field" })
    );
    expect(formatFailureLines(schemaCause)).toEqual([
      "The command input or server response was invalid.",
    ]);
    expect(formatDebugCause(schemaCause)).not.toContain("secret-server-field");
  });

  test("allows printable server reasons within the length limit and falls back otherwise", () => {
    const allowed = [
      "The family value is missing or invalid.",
      "Choose a date from 2027-01-02 to 2027-07-02.",
      "Оберіть дату з 2027-01-02 до 2027-07-02.",
      'The standalone access-code creation outcome is ambiguous. Do not retry automatically; inspect the access code "Guest" (attempt 01980000-0000-7000-8000-000000000001) in the Igloohome app over Bluetooth, or verify it is absent, then rerun with --provider-credential-removed 01980000-0000-7000-8000-000000000001 to reconcile.',
    ];
    for (const reason of allowed) {
      expect(
        formatFailureLines(
          causeOf(Effect.fail(new PublicApiToolError({ message: reason })))
        )
      ).toEqual([reason]);
    }

    for (const rejected of ["   ", "bad\u001b[2K\rline", "a".repeat(351)]) {
      expect(
        formatFailureLines(
          causeOf(Effect.fail(new PublicApiToolError({ message: rejected })))
        )
      ).toEqual(["The public request failed."]);
    }

    expect(
      formatFailureLines(
        causeOf(Effect.fail(new CliMutationRejected({ message: "bad\nline" })))
      )
    ).toEqual(["The server rejected the request."]);
    expect(
      formatFailureLines(
        causeOf(Effect.fail(new CliMutationUncertain({ message: allowed[3]! })))
      )
    ).toEqual([allowed[3]!]);
  });

  test("reports defects with class name only, strips stack message line, and lists every cause in debug", async () => {
    const defectCause = causeOf(Effect.die(new TypeError("raw defect secret")));
    expect(formatFailureLines(defectCause)).toEqual([
      "dhw hit an internal error (TypeError). Re-run with --log-level debug for details.",
    ]);
    const defectDebug = formatDebugCause(defectCause);
    expect(defectDebug).toContain("Defect: TypeError");
    expect(defectDebug).toMatch(/\bat\s+/);
    expect(defectDebug).not.toContain("raw defect secret");

    const promotedExit = await Effect.runPromiseExit(
      Effect.acquireUseRelease(
        Effect.succeed("resource"),
        () =>
          Effect.fail(
            new PublicApiToolError({
              message: "Choose a valid date.",
              operation: "quote",
            })
          ),
        () =>
          Effect.promise(async () => {
            throw new TypeError("close failed secret");
          })
      )
    );
    expect(Exit.isFailure(promotedExit)).toBe(true);
    if (Exit.isSuccess(promotedExit)) return;

    expect(formatFailureLines(promotedExit.cause)).toEqual([
      "Choose a valid date.",
      "dhw also hit an internal error (TypeError). Re-run with --log-level debug for details.",
    ]);
    const promotedDebug = formatDebugCause(promotedExit.cause);
    expect(promotedDebug).toContain(
      "Failure: PublicApiToolError operation=quote"
    );
    expect(promotedDebug).toContain("Defect: TypeError");
    expect(promotedDebug).not.toContain("close failed secret");

    // Every cause in cause.reasons is listed without merging equal ones.
    const repeated = Cause.combine(
      Cause.fail(new Error("first")),
      Cause.combine(
        Cause.fail(new Error("second")),
        Cause.die(new RangeError("third"))
      )
    );
    const repeatedDebug = formatDebugCause(repeated);
    expect(repeatedDebug.match(/Failure: Error/g)).toHaveLength(2);
    expect(repeatedDebug).toContain("Defect: RangeError");
    expect(repeatedDebug).not.toContain("first");
    expect(repeatedDebug).not.toContain("third");
  });

  test("keeps access token, grant code, verifier, and headers out of error and debug output when sign-in and staff calls fail", async () => {
    const accessToken = Schema.decodeUnknownSync(CliAccessToken)(
      `tok_secret_${"a".repeat(32)}`
    );
    const grantToken = Schema.decodeUnknownSync(CliGrantToken)(
      `grant_secret_${"b".repeat(30)}`
    );
    const authCode = Schema.decodeUnknownSync(CliAuthenticationCode)(
      `code_secret_${"c".repeat(31)}`
    );
    const verifier = Schema.decodeUnknownSync(CliAuthenticationVerifier)(
      `verifier_secret_${"d".repeat(27)}`
    );
    const bypassHeader = "bypass_secret_header_value";

    const failingHttp = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("upstream server failure", { status: 502 })
          )
        )
      )
    );
    const clientLayer = WorkspaceAdminApiClient.Default.pipe(
      Layer.provide(failingHttp),
      Layer.provide(
        Layer.succeed(DhwConfig, {
          baseUrl: new URL("https://workspace.example.test"),
          requestHeaders: {
            "x-vercel-protection-bypass": Redacted.make(bypassHeader),
          },
          isCi: true,
          stateDirectory: "/tmp/dhw-error-reporting-test",
          updateChecksDisabled: true,
        })
      )
    );

    const grantExit = await WorkspaceAdminApiClient.pipe(
      Effect.flatMap((api) =>
        api.exchangeGrant({ code: authCode, grantToken, verifier })
      ),
      Effect.provide(clientLayer),
      Effect.exit,
      Effect.runPromise
    );
    const statusExit = await WorkspaceAdminApiClient.pipe(
      Effect.flatMap((api) => api.getAuthenticationStatus(authCode)),
      Effect.provide(clientLayer),
      Effect.exit,
      Effect.runPromise
    );
    const staffExit = await WorkspaceAdminApiClient.pipe(
      Effect.flatMap((api) => api.getOverview(Redacted.make(accessToken))),
      Effect.provide(clientLayer),
      Effect.exit,
      Effect.runPromise
    );
    const rawHttpRequest = HttpClientRequest.get(
      `https://workspace.example.test/api/v1/cli/status?code=${authCode}`
    ).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${accessToken}`),
      HttpClientRequest.setHeader("x-vercel-protection-bypass", bypassHeader)
    );
    const rawHttpCause = Cause.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.StatusCodeError({
          request: rawHttpRequest,
          response: HttpClientResponse.fromWeb(
            rawHttpRequest,
            new Response("boom", { status: 502 })
          ),
        }),
      })
    );

    const causes: Array<Cause.Cause<unknown>> = [rawHttpCause];
    const exits: ReadonlyArray<Exit.Exit<unknown, unknown>> = [
      grantExit,
      statusExit,
      staffExit,
    ];
    for (const exit of exits) {
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) causes.push(exit.cause);
    }

    for (const cause of causes) {
      const combined = [
        ...formatFailureLines(cause),
        formatDebugCause(cause),
      ].join("\n");
      for (const secret of [
        accessToken,
        grantToken,
        authCode,
        verifier,
        bypassHeader,
      ]) {
        expect(combined).not.toContain(secret);
      }
    }
    expect(formatDebugCause(rawHttpCause)).toBe(
      "Failure: HttpClientError(StatusCodeError) GET https://workspace.example.test/api/v1/cli/status status=502"
    );
  });

  test("writes clean stderr at Info level, adds debug metadata at Debug level, and skips ShowHelp and interrupts", async () => {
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
        new AuthenticationRequiredError({
          message: "Run dhw auth before using administration commands.",
        })
      )
    );
    expect(await runReport(failCause, "Info")).toEqual({
      stdout: [],
      stderr: ["Run dhw auth before using administration commands."],
    });
    const debug = await runReport(failCause, "Debug");
    expect(debug.stdout).toEqual([]);
    expect(debug.stderr[0]).toBe(
      "Run dhw auth before using administration commands."
    );
    expect(debug.stderr.slice(1).join("\n")).toContain(
      "Failure: AuthenticationRequiredError"
    );

    expect(
      await runReport(
        causeOf(
          Effect.fail(
            new CliError.ShowHelp({ commandPath: ["dhw"], errors: [] })
          )
        ),
        "Debug"
      )
    ).toEqual({ stdout: [], stderr: [] });
    expect(await runReport(Cause.interrupt(1), "Debug")).toEqual({
      stdout: [],
      stderr: [],
    });
  });
});
