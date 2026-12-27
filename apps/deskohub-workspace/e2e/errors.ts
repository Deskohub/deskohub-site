import { Data, Effect } from "effect";
import type { WorkspaceE2EDiagnosticCode } from "./diagnostic-codes";
import { redact, redactDiagnosticText } from "./redaction";

export {
  isNexiWebhookDiagnosticCode,
  isWorkspaceE2EDiagnosticCode,
  type NexiHostedPaymentDiagnosticCode,
  type NexiHostedPaymentPageStateCode,
  type NexiHostedPaymentStep,
  parseNexiHostedPaymentDiagnosticCode,
  toNexiHostedPaymentDiagnosticCode,
  type WorkspaceE2EAccountLocaleSwitchDiagnosticCode,
  type WorkspaceE2EAccountPasskeyDiagnosticCode,
  type WorkspaceE2EDiagnosticCode,
  type WorkspaceE2EProfileNavigationDiagnosticCode,
  type WorkspaceE2EReservationExistingCustomerDiagnosticCode,
} from "./diagnostic-codes";

export class WorkspaceE2EError extends Data.TaggedError("WorkspaceE2EError")<{
  readonly cause?: unknown;
  readonly causes?: readonly unknown[];
  readonly cleanupFailure?: unknown;
  readonly diagnosticCode?: WorkspaceE2EDiagnosticCode;
  readonly message: string;
  readonly operation?: string;
  readonly reason?: "timeout";
}> {}

export const toWorkspaceE2EError = (operation: string, cause: unknown) =>
  cause instanceof WorkspaceE2EError
    ? cause
    : new WorkspaceE2EError({
        cause,
        message: `${operation} failed: ${getCauseMessage(cause)}`,
        operation,
      });

export const workspaceE2EError = (
  message: string,
  options: {
    readonly cause?: unknown;
    readonly causes?: readonly unknown[];
    readonly cleanupFailure?: unknown;
    readonly diagnosticCode?: WorkspaceE2EDiagnosticCode;
    readonly operation?: string;
  } = {}
) => new WorkspaceE2EError({ message, ...options });

export const workspaceE2ETimeoutError = (
  message: string,
  options: {
    readonly cause?: unknown;
    readonly diagnosticCode?: WorkspaceE2EDiagnosticCode;
    readonly operation?: string;
  } = {}
) => new WorkspaceE2EError({ message, ...options, reason: "timeout" });

export const withWorkspaceE2EDiagnosticCode =
  (diagnosticCode: WorkspaceE2EDiagnosticCode) =>
  <A, R>(
    effect: Effect.Effect<A, WorkspaceE2EError, R>
  ): Effect.Effect<A, WorkspaceE2EError, R> =>
    effect.pipe(
      Effect.mapError((error) =>
        error.diagnosticCode
          ? error
          : new WorkspaceE2EError({
              cause: error.cause,
              causes: error.causes,
              cleanupFailure: error.cleanupFailure,
              diagnosticCode,
              message: error.message,
              operation: error.operation,
              reason: error.reason,
            })
      )
    );

/**
 * Reports `effect` running out of time as an ordinary `<operation> failed`,
 * for a bound that is a safety net rather than the case's timing contract,
 * such as a page evaluation's deadline.
 */
export const withoutWorkspaceE2ETimeout =
  (operation: string) =>
  <A, R>(
    effect: Effect.Effect<A, WorkspaceE2EError, R>
  ): Effect.Effect<A, WorkspaceE2EError, R> =>
    effect.pipe(
      Effect.mapError((error) =>
        error.reason === "timeout"
          ? workspaceE2EError(`${operation} failed`, { operation })
          : error
      )
    );

export const failWorkspaceE2E = (
  message: string,
  options: {
    readonly cause?: unknown;
    readonly causes?: readonly unknown[];
    readonly operation?: string;
  } = {}
) => Effect.fail(workspaceE2EError(message, options));

export const isWorkspaceE2ETimeout = (
  cause: unknown,
  seen: Set<unknown> = new Set()
): boolean => {
  if (!cause || (typeof cause !== "object" && typeof cause !== "function"))
    return false;
  if (seen.has(cause)) return false;
  seen.add(cause);

  if (cause instanceof WorkspaceE2EError) {
    if (cause.reason === "timeout") return true;
    if (cause.cause !== undefined && isWorkspaceE2ETimeout(cause.cause, seen))
      return true;
    return (
      cause.causes?.some((nestedCause) =>
        isWorkspaceE2ETimeout(nestedCause, seen)
      ) ?? false
    );
  }

  if (cause instanceof AggregateError)
    return cause.errors.some((error) => isWorkspaceE2ETimeout(error, seen));
  if (cause instanceof Error && cause.cause !== undefined)
    return isWorkspaceE2ETimeout(cause.cause, seen);
  return false;
};

export const tryWorkspaceE2EPromise = <A>(
  operation: string,
  try_: (signal: AbortSignal) => Promise<A>
) =>
  Effect.tryPromise({
    catch: (cause) => toWorkspaceE2EError(operation, cause),
    try: try_,
  });

export const tryWorkspaceE2ESync = <A>(operation: string, try_: () => A) =>
  Effect.try({
    catch: (cause) => toWorkspaceE2EError(operation, cause),
    try: try_,
  });

export const formatWorkspaceE2EFailure = (cause: unknown) =>
  redact(formatUnknownFailure(cause, new Set()));

const formatUnknownFailure = (cause: unknown, seen: Set<unknown>): string => {
  if (seen.has(cause)) return "[circular cause]";
  if (cause && typeof cause === "object") seen.add(cause);

  if (cause instanceof WorkspaceE2EError) {
    const parts = [cause.stack ?? cause.message];
    if (cause.causes?.length) {
      parts.push(
        "Causes:",
        ...cause.causes.map((nestedCause, index) =>
          indent(`${index + 1}. ${formatUnknownFailure(nestedCause, seen)}`)
        )
      );
    } else if (cause.cause !== undefined) {
      parts.push("Caused by:", indent(formatUnknownFailure(cause.cause, seen)));
    }
    if (cause.cleanupFailure !== undefined) {
      parts.push(
        "Cleanup failed:",
        indent(formatUnknownFailure(cause.cleanupFailure, seen))
      );
    }
    return parts.join("\n");
  }

  if (cause instanceof AggregateError) {
    return [
      cause.stack ?? cause.message,
      "Causes:",
      ...cause.errors.map((nestedCause, index) =>
        indent(`${index + 1}. ${formatUnknownFailure(nestedCause, seen)}`)
      ),
    ].join("\n");
  }

  if (cause instanceof Error) return cause.stack ?? cause.message;
  return String(cause);
};

const getCauseMessage = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

/**
 * The first line of a browser failure, with registered secrets, URLs, and
 * token-like runs redacted, so a boundary that keeps Playwright messages out
 * of its reports can still say which failure it met.
 */
export const describeBrowserFailure = (cause: unknown) => {
  const name = cause instanceof Error ? cause.name : "failure";
  const [firstLine = ""] = redactDiagnosticText(getCauseMessage(cause)).split(
    "\n"
  );
  return `${name}: ${firstLine.slice(0, 200)}`;
};

const indent = (value: string) =>
  value
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");
