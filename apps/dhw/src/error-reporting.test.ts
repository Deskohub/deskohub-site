import { describe, expect, test } from "bun:test";
import {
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
  References,
  Schema,
} from "effect";
import { CliError } from "effect/cli";
import {
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import {
  AuthenticationRequiredError,
  ConfirmationRequiredError,
  InvalidMutationInputError,
} from "./command-runtime";
import {
  formatDebugCause,
  formatFailureLines,
  readSafeServerReason,
  rememberProcessSecret,
  rememberSentText,
  rememberSentValue,
  reportFailureCause,
} from "./error-reporting";
import { PublicApiToolError } from "./public-api";

const causeOf = (effect: Effect.Effect<unknown, unknown>) => {
  const exit = Effect.runSyncExit(effect);
  if (Exit.isSuccess(exit)) {
    throw new Error("Expected failure exit");
  }
  return exit.cause;
};

describe("error reporting", () => {
  test("prints allowlisted dhw typed errors as one readable line and falls back for foreign errors", () => {
    const ownedCause = causeOf(
      Effect.fail(
        new InvalidMutationInputError({
          message: "First line\nSecond line",
        })
      )
    );
    expect(formatFailureLines(ownedCause)).toEqual(["First line Second line"]);

    const foreignMarker = "FOREIGN_EXCEPTION_SECRET_111";
    const foreignCause = Cause.fail(
      new Error(`foreign ${foreignMarker}`, {
        cause: new Error(`https://example.invalid/login?code=${foreignMarker}`),
      })
    );
    expect(formatFailureLines(foreignCause)).toEqual(["Command failed."]);
    expect(formatDebugCause(foreignCause)).toBe("Failure: Error cause=Error");
    expect(formatDebugCause(foreignCause)).not.toContain(foreignMarker);

    const schemaCause = causeOf(
      Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.Finite }), {
        reportInput: true,
      })({ id: foreignMarker })
    );
    expect(formatFailureLines(schemaCause)).toEqual([
      "The command input or server response was invalid.",
    ]);
    expect(formatDebugCause(schemaCause)).not.toContain(foreignMarker);
  });

  test("allows real server reasons and rejects URLs, auth headers, overlong text, control chars, held secrets, and sent text", () => {
    const realReasons = [
      "The family value is missing or invalid.",
      "Choose a date from 2027-01-02 to 2027-07-02.",
      "Cowork has 2 seats left on 2027-01-10.",
      "Die Zahlung für diese Reservierung wird noch verarbeitet, und der Zahlungslink ist bereits abgelaufen. Prüf den Status der Reservierung, statt sie neu zu erstellen.",
      'The standalone access-code creation outcome is ambiguous. Do not retry automatically; inspect the access code "Guest" (attempt 01980000-0000-7000-8000-000000000001) in the Igloohome app over Bluetooth, or verify it is absent, then rerun with --provider-credential-removed 01980000-0000-7000-8000-000000000001 to reconcile.',
    ];
    for (const reason of realReasons) {
      expect(readSafeServerReason(reason)).toBe(reason);
    }

    const secretToken = "tok_process_held_secret_987";
    const grantCode = "grant_code_secret_654";
    const approvalLink =
      "https://workspace.example.test/admin/cli/authenticate?code=approval_secret_321";
    const sentMemo = "UNIQUE_SENT_MEMO_VALUE_777";
    rememberProcessSecret(`Bearer ${secretToken}`);
    rememberProcessSecret(grantCode);
    rememberProcessSecret(approvalLink);
    rememberSentText(JSON.stringify({ entries: [{ memo: sentMemo }] }));
    rememberSentValue({ entries: [{ memo: sentMemo }] });

    const blockedReasons = [
      "   ",
      "bad\u001b[2K\rline\u009b2K",
      "Visit https://example.invalid/admin/cli/approve?code=MARKER_URL",
      "Open /admin/cli/authenticate?code=MARKER_PATH",
      "Authorization: Basic MARKER_BASIC_AUTH",
      `Session rejected for ${secretToken}`,
      `Grant ${grantCode} failed`,
      `Reflected ${sentMemo} in error`,
      "a".repeat(351),
    ];
    for (const reason of blockedReasons) {
      expect(readSafeServerReason(reason)).toBeUndefined();
    }

    expect(
      formatFailureLines(
        causeOf(
          Effect.fail(
            new CliMutationRejected({ message: `Leaked ${secretToken}` })
          )
        )
      )
    ).toEqual(["The server rejected the request."]);
    expect(
      formatFailureLines(
        causeOf(
          Effect.fail(
            new PublicApiToolError({ message: `Reflected ${sentMemo}` })
          )
        )
      )
    ).toEqual(["The public request failed."]);
    expect(
      formatFailureLines(
        causeOf(
          Effect.fail(new CliMutationUncertain({ message: realReasons[4]! }))
        )
      )
    ).toEqual([realReasons[4]!]);
  });

  test("reports defects with class name only and strips the message line from debug stacks", () => {
    const marker = "DEFECT_SECRET_MESSAGE_222";
    const cause = causeOf(Effect.die(new TypeError(`cannot read ${marker}`)));

    const lines = formatFailureLines(cause);
    expect(lines).toEqual([
      "dhw hit an internal error (TypeError). Re-run with --log-level debug for details.",
    ]);
    expect(lines[0]).not.toContain(marker);

    const debug = formatDebugCause(cause);
    expect(debug).toContain("Defect: TypeError");
    expect(debug).toMatch(/\bat\s+/);
    expect(debug).not.toContain(marker);
  });

  test("summarizes expected failure plus cleanup defect promoted by Effect, listing every distinct cause in debug", async () => {
    const secretClose = "SECRET_CLOSE_MESSAGE_333";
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
            throw new TypeError(secretClose);
          })
      )
    );
    expect(Exit.isFailure(promotedExit)).toBe(true);
    if (Exit.isSuccess(promotedExit)) return;

    const promotedLines = formatFailureLines(promotedExit.cause);
    expect(promotedLines).toEqual([
      "Choose a valid date.",
      "dhw also hit an internal error (TypeError). Re-run with --log-level debug for details.",
    ]);
    expect(promotedLines[0]?.toLowerCase()).not.toContain("unexpected");

    const promotedDebug = formatDebugCause(promotedExit.cause);
    expect(promotedDebug).toContain(
      "Failure: PublicApiToolError operation=quote"
    );
    expect(promotedDebug).toContain("Defect: TypeError");
    expect(promotedDebug).toMatch(/\bat\s+/);
    expect(promotedDebug).not.toContain(secretClose);
    expect(promotedDebug).not.toContain("Choose a valid date.");

    const combinedCause = Cause.combine(
      Cause.fail(
        new PublicApiToolError({
          message: "First reason.",
          operation: "quote",
        })
      ),
      Cause.combine(
        Cause.fail(
          new ConfirmationRequiredError({
            message: "Second reason.",
            operation: "administration.cancelReservation",
          })
        ),
        Cause.die(new RangeError("SECRET_COMBINED_DEFECT"))
      )
    );
    expect(formatFailureLines(combinedCause)).toEqual([
      "First reason.",
      "dhw also hit an internal error (RangeError). Re-run with --log-level debug for details.",
    ]);
    const combinedDebug = formatDebugCause(combinedCause);
    expect(combinedDebug).toContain(
      "Failure: PublicApiToolError operation=quote"
    );
    expect(combinedDebug).toContain(
      "Failure: ConfirmationRequiredError operation=administration.cancelReservation"
    );
    expect(combinedDebug).toContain("Defect: RangeError");
    expect(combinedDebug).not.toContain("SECRET_COMBINED_DEFECT");
  });

  test("logs only safe HTTP metadata without tokens, headers, query strings, or bodies", () => {
    const secretToken = "tok_http_secret_987654321";
    const secretHeader = "bypass_secret_value_555";
    const secretBody = "secret_request_body_payload";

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

    const lines = formatFailureLines(cause);
    const debug = formatDebugCause(cause);

    expect(lines).toEqual(["The CLI API request failed with HTTP 502."]);
    expect(debug).toBe(
      "Failure: HttpClientError(StatusCodeError) POST https://workspace.example.test/api/v1/cli/overview status=502"
    );
    for (const output of [...lines, debug]) {
      expect(output).not.toContain(secretToken);
      expect(output).not.toContain(secretHeader);
      expect(output).not.toContain(secretBody);
      expect(output).not.toContain("secret-query");
      expect(output).not.toContain("internal failure details");
    }
  });

  test("writes exact lines at Info level, adds allowlisted debug metadata at Debug level, and skips ShowHelp/interrupts", async () => {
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

    const normal = await runReport(failCause, "Info");
    expect(normal.stdout).toEqual([]);
    expect(normal.stderr).toEqual([
      "Run dhw auth before using administration commands.",
    ]);

    const debug = await runReport(failCause, "Debug");
    expect(debug.stdout).toEqual([]);
    expect(debug.stderr[0]).toBe(
      "Run dhw auth before using administration commands."
    );
    expect(debug.stderr.slice(1).join("\n")).toContain(
      "Failure: AuthenticationRequiredError"
    );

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
