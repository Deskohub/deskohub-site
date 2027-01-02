import { Cause, Console, Effect, Runtime } from "effect";
import { CliError } from "effect/cli";
import { HttpClientError } from "effect/http";
import { readSafeServerText, sanitizeTerminalLine } from "./terminal-text";

const serverOriginatingTags = new Set([
  "CliAuthenticationRateLimited",
  "CliGrantRejected",
  "CliInputInvalid",
  "CliMutationInProgress",
  "CliMutationRejected",
  "CliMutationUncertain",
  "CliResourceNotFound",
  "CliServiceUnavailable",
  "CliSessionUnauthorized",
  "CliStandaloneAccessCodeCleanupRequired",
  "CliStandaloneAccessCodeReconciled",
  "PublicApiToolError",
]);

/**
 * Removes bearer tokens, authorization headers, and CLI sign-in links before
 * writing any error or debug line.
 */
export const redactSecrets = (text: string): string =>
  text
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(
      /\bauthorization\s*[:=]\s*(?:Bearer\s+)?[^\s,;]+/gi,
      "authorization=[redacted]"
    )
    .replace(
      /https?:\/\/\S*\/admin\/cli\/authenticate\S*/gi,
      "[redacted sign-in link]"
    )
    .replace(/\/admin\/cli\/authenticate\?\S+/gi, "[redacted sign-in link]");

const safeUrlOriginAndPath = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "[invalid-url]";
  }
};

const readTag = (value: unknown): string | undefined =>
  typeof value === "object" &&
  value !== null &&
  "_tag" in value &&
  typeof value._tag === "string"
    ? value._tag
    : undefined;

const readStringProperty = (
  value: unknown,
  key: string
): string | undefined => {
  if (typeof value !== "object" || value === null || !(key in value)) {
    return undefined;
  }
  const field: unknown = Reflect.get(value, key);
  return typeof field === "string" ? field : undefined;
};

const formatServerErrorMessage = (tag: string, rawMessage: string): string => {
  const safe = readSafeServerText(rawMessage);
  if (safe !== undefined) {
    return sanitizeTerminalLine(redactSecrets(safe));
  }
  return tag === "PublicApiToolError"
    ? "The public request failed."
    : "The server rejected the request.";
};

const formatExpectedError = (error: unknown): string => {
  if (HttpClientError.isHttpClientError(error)) {
    return error.response !== undefined
      ? `The CLI API request failed with HTTP ${error.response.status}.`
      : "The CLI API request could not be completed.";
  }

  const tag = readTag(error);
  const message =
    error instanceof Error
      ? error.message
      : readStringProperty(error, "message");

  if (tag !== undefined && serverOriginatingTags.has(tag)) {
    return message !== undefined
      ? formatServerErrorMessage(tag, message)
      : "The server rejected the request.";
  }

  if (message !== undefined) {
    const clean = sanitizeTerminalLine(redactSecrets(message));
    if (clean.length > 0) return clean;
  }

  return "Command failed.";
};

const readDefectMessage = (defect: unknown): string | undefined => {
  if (defect instanceof Error) return defect.message;
  if (typeof defect === "string") return defect;
  return undefined;
};

const formatUnexpectedDefect = (defect: unknown): string => {
  const rawMessage = readDefectMessage(defect);
  if (rawMessage !== undefined) {
    const clean = sanitizeTerminalLine(redactSecrets(rawMessage));
    if (clean.length > 0) return `Unexpected error: ${clean}`;
  }
  return "Unexpected error.";
};

/**
 * Turns any failure cause into one readable, terminal-safe line without
 * timestamps, stack frames, or secrets.
 */
export const formatFailureLine = (cause: Cause.Cause<unknown>): string => {
  const fail = cause.reasons.find(Cause.isFailReason);
  if (fail !== undefined) {
    return formatExpectedError(fail.error);
  }
  const die = cause.reasons.find(Cause.isDieReason);
  if (die !== undefined) {
    return formatUnexpectedDefect(die.defect);
  }
  return "Command failed.";
};

const summarizeUnknownForDebug = (value: unknown, depth = 0): string => {
  if (depth > 2) return "[cause]";
  if (HttpClientError.isHttpClientError(value)) {
    const status =
      value.response !== undefined ? ` status=${value.response.status}` : "";
    return `HttpClientError(${value.reason._tag}) ${value.request.method} ${safeUrlOriginAndPath(value.request.url)}${status}`;
  }
  if (typeof value === "string") {
    return sanitizeTerminalLine(redactSecrets(value));
  }
  if (typeof value !== "object" || value === null) {
    return String(value);
  }
  const tag = readTag(value);
  const name = tag ?? (value instanceof Error ? value.name : "Error");
  const code = readStringProperty(value, "code");
  const detail = readStringProperty(value, "detail");
  const operation = readStringProperty(value, "operation");
  const message =
    value instanceof Error
      ? value.message
      : readStringProperty(value, "message");
  const parts = [name];
  if (code) parts.push(`code=${sanitizeTerminalLine(redactSecrets(code))}`);
  if (operation) {
    parts.push(`operation=${sanitizeTerminalLine(redactSecrets(operation))}`);
  }
  if (detail) {
    parts.push(`detail=${sanitizeTerminalLine(redactSecrets(detail))}`);
  }
  if (message) {
    const safeMsg =
      tag !== undefined && serverOriginatingTags.has(tag)
        ? formatServerErrorMessage(tag, message)
        : sanitizeTerminalLine(redactSecrets(message));
    if (safeMsg.length > 0) parts.push(`message=${safeMsg}`);
  }
  if ("cause" in value && value.cause !== undefined && value.cause !== null) {
    parts.push(`cause=${summarizeUnknownForDebug(value.cause, depth + 1)}`);
  }
  return parts.join(" ");
};

/**
 * Formats a failure cause for `--log-level debug` on stderr, omitting headers,
 * tokens, sign-in links, and request bodies.
 */
export const formatDebugCause = (cause: Cause.Cause<unknown>): string => {
  const fail = cause.reasons.find(Cause.isFailReason);
  if (fail !== undefined) {
    return `Failure: ${summarizeUnknownForDebug(fail.error)}`;
  }
  const die = cause.reasons.find(Cause.isDieReason);
  if (die !== undefined) {
    const defect = die.defect;
    const summary = summarizeUnknownForDebug(defect);
    const stack =
      defect instanceof Error && typeof defect.stack === "string"
        ? `\n${redactSecrets(defect.stack)}`
        : "";
    return `Defect: ${summary}${stack}`;
  }
  return "Failure: unknown cause";
};

/**
 * Reports an unhandled command failure to stderr as one clean line, plus a
 * sanitized cause log when `--log-level debug` is enabled. Skips interrupts
 * and errors already presented by `effect/cli` (such as `ShowHelp`).
 */
export const reportFailureCause = (
  cause: Cause.Cause<unknown>
): Effect.Effect<void> => {
  if (Cause.hasInterruptsOnly(cause)) return Effect.void;
  const squashed = Cause.squash(cause);
  if (CliError.isCliError(squashed) && squashed._tag === "ShowHelp") {
    return Effect.void;
  }
  if (!Runtime.getErrorReported(squashed)) {
    return Effect.void;
  }
  return Console.error(formatFailureLine(cause)).pipe(
    Effect.andThen(Effect.logDebug(formatDebugCause(cause)))
  );
};
