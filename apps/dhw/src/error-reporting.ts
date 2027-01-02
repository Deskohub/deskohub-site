import { Cause, Console, Effect, Runtime, Schema } from "effect";
import { CliError } from "effect/cli";
import { HttpClientError } from "effect/http";
import { readSafeServerText, sanitizeTerminalLine } from "./terminal-text";

const dhwOwnedTags = new Set([
  "AccessCodeAttemptReservationError",
  "AuthenticationFlowError",
  "AuthenticationRequiredError",
  "AutomationDryRunTimeoutError",
  "AutomationFlowMissingError",
  "ConfirmationRequiredError",
  "CredentialStoreError",
  "DhwConfigError",
  "ExecutableInstallerError",
  "GithubReleaseError",
  "InvalidMutationInputError",
  "InvoiceFiltersUnsupportedError",
  "PublicApiRequestError",
  "PublicApiTimeoutError",
  "UpdateError",
]);

const serverTags = new Set([
  "CliApiRequestError",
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

const serverFallbacks: Record<string, string> = {
  PublicApiToolError: "The public request failed.",
  CliApiRequestError: "The CLI API request could not be completed.",
};

const safeClassName = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const safeIdentifier = /^[A-Za-z0-9._-]+$/;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const blockedServerText =
  /\b[a-z][a-z0-9+.-]*:\/\/|\/admin\/cli\/(?:authenticate|approve)\b|\bauthorization\s*:/i;

const heldSecrets = new Set<string>();
const sentTexts = new Set<string>();

export const rememberProcessSecret = (value: string): void => {
  const trimmed = value.trim();
  if (trimmed.length < 4) return;
  heldSecrets.add(trimmed.toLowerCase());
  const space = trimmed.indexOf(" ");
  if (space > 0 && trimmed.length - space - 1 >= 4) {
    heldSecrets.add(
      trimmed
        .slice(space + 1)
        .trim()
        .toLowerCase()
    );
  }
};

export const rememberSentText = (value: string): void => {
  const trimmed = value.trim();
  if (trimmed.length >= 12 && !uuidPattern.test(trimmed)) {
    sentTexts.add(trimmed);
  }
};

export const rememberSentValue = (value: unknown, depth = 0): void => {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") {
    rememberSentText(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) rememberSentValue(item, depth + 1);
  } else if (typeof value === "object") {
    for (const item of Object.values(value)) rememberSentValue(item, depth + 1);
  }
};

const containsSensitiveValue = (text: string): boolean => {
  const lower = text.toLowerCase();
  for (const secret of heldSecrets) if (lower.includes(secret)) return true;
  for (const sent of sentTexts) if (text.includes(sent)) return true;
  return false;
};

/** Allows a single printable server reason without URLs, held secrets, or sent text. */
export const readSafeServerReason = (value: unknown): string | undefined => {
  const safe = readSafeServerText(value);
  return safe !== undefined &&
    safe.length <= 350 &&
    !blockedServerText.test(safe) &&
    !containsSensitiveValue(safe)
    ? safe
    : undefined;
};

const readField = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && key in value
    ? Reflect.get(value, key)
    : undefined;

const readTag = (value: unknown): string | undefined => {
  const tag = readField(value, "_tag");
  return typeof tag === "string" ? tag : undefined;
};

const classNameOf = (value: unknown): string =>
  value instanceof Error && safeClassName.test(value.name)
    ? value.name
    : "Error";

const isKnownExpected = (value: unknown): boolean => {
  if (HttpClientError.isHttpClientError(value) || Schema.isSchemaError(value)) {
    return true;
  }
  const tag = readTag(value);
  return (
    tag !== undefined &&
    (dhwOwnedTags.has(tag) ||
      serverTags.has(tag) ||
      tag === "ConfigError" ||
      tag === "QuitError")
  );
};

const formatExpectedError = (error: unknown): string => {
  if (HttpClientError.isHttpClientError(error)) {
    return error.response !== undefined
      ? `The CLI API request failed with HTTP ${error.response.status}.`
      : "The CLI API request could not be completed.";
  }
  if (Schema.isSchemaError(error)) {
    return "The command input or server response was invalid.";
  }
  const tag = readTag(error);
  if (tag === "ConfigError") return "The dhw configuration is invalid.";
  if (tag === "QuitError") return "Cancelled.";
  const rawMessage =
    error instanceof Error ? error.message : readField(error, "message");
  if (tag !== undefined && serverTags.has(tag)) {
    return (
      readSafeServerReason(rawMessage) ??
      serverFallbacks[tag] ??
      "The server rejected the request."
    );
  }
  if (
    tag !== undefined &&
    dhwOwnedTags.has(tag) &&
    typeof rawMessage === "string"
  ) {
    const clean = sanitizeTerminalLine(rawMessage);
    if (clean.length > 0 && !containsSensitiveValue(clean)) return clean;
  }
  return "Command failed.";
};

const partitionReasons = (cause: Cause.Cause<unknown>) => {
  const expected: Array<unknown> = [];
  const defects: Array<unknown> = [];
  for (const reason of cause.reasons) {
    if (Cause.isInterruptReason(reason)) continue;
    const value = Cause.isFailReason(reason) ? reason.error : reason.defect;
    if (CliError.isCliError(value) && value._tag === "ShowHelp") continue;
    if (!Runtime.getErrorReported(value)) continue;
    // Effect promotes an operation's failure to a defect if cleanup also fails.
    if (Cause.isFailReason(reason) || isKnownExpected(value)) {
      expected.push(value);
    } else {
      defects.push(value);
    }
  }
  return { expected, defects };
};

export const formatFailureLines = (
  cause: Cause.Cause<unknown>
): ReadonlyArray<string> => {
  const { expected, defects } = partitionReasons(cause);
  const defectLine = (also: boolean) =>
    `dhw ${also ? "also " : ""}hit an internal error (${classNameOf(defects[0])}). Re-run with --log-level debug for details.`;
  if (expected.length > 0) {
    return defects.length > 0
      ? [formatExpectedError(expected[0]), defectLine(true)]
      : [formatExpectedError(expected[0])];
  }
  return defects.length > 0 ? [defectLine(false)] : [];
};

const safeUrlOriginAndPath = (rawUrl: string): string => {
  try {
    const { origin, pathname } = new URL(rawUrl);
    return `${origin}${pathname}`;
  } catch {
    return "[invalid-url]";
  }
};

const formatMetadata = (value: unknown, depth = 0): string => {
  if (HttpClientError.isHttpClientError(value)) {
    const status =
      value.response !== undefined ? ` status=${value.response.status}` : "";
    return `HttpClientError(${value.reason._tag}) ${value.request.method} ${safeUrlOriginAndPath(value.request.url)}${status}`;
  }
  const tag = readTag(value);
  const parts = [
    tag !== undefined && safeIdentifier.test(tag) ? tag : classNameOf(value),
  ];
  const status = readField(value, "status");
  if (typeof status === "number" && Number.isInteger(status)) {
    parts.push(`status=${status}`);
  }
  const operation = readField(value, "operation");
  if (
    typeof operation === "string" &&
    safeIdentifier.test(operation) &&
    tag !== undefined &&
    (dhwOwnedTags.has(tag) || tag === "PublicApiToolError")
  ) {
    parts.push(`operation=${operation}`);
  }
  const nested = depth < 2 ? readField(value, "cause") : undefined;
  if (typeof nested === "object" && nested !== null) {
    parts.push(`cause=${formatMetadata(nested, depth + 1)}`);
  }
  return parts.join(" ");
};

const formatStackFrames = (defect: unknown): string => {
  if (!(defect instanceof Error) || typeof defect.stack !== "string") return "";
  const frames = defect.stack
    .split(/\r?\n/)
    .slice(1)
    .filter((line) => /^\s+at\s+/.test(line))
    .map((line) => `  ${sanitizeTerminalLine(line)}`)
    .filter((line) => line.length > 2 && !containsSensitiveValue(line));
  return frames.length > 0 ? `\n${frames.join("\n")}` : "";
};

export const formatDebugCause = (cause: Cause.Cause<unknown>): string => {
  const { expected, defects } = partitionReasons(cause);
  const entries = new Set<string>();
  for (const error of expected)
    entries.add(`Failure: ${formatMetadata(error)}`);
  for (const defect of defects) {
    entries.add(
      `Defect: ${formatMetadata(defect)}${formatStackFrames(defect)}`
    );
  }
  return entries.size > 0 ? [...entries].join("\n") : "Failure: unknown cause";
};

export const reportFailureCause = (
  cause: Cause.Cause<unknown>
): Effect.Effect<void> => {
  const lines = formatFailureLines(cause);
  if (lines.length === 0) return Effect.void;
  return Effect.forEach(lines, (line) => Console.error(line), {
    discard: true,
  }).pipe(Effect.andThen(Effect.logDebug(formatDebugCause(cause))));
};
