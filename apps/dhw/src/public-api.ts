import {
  Client,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Config, Data, Duration, Effect } from "effect";
import { DHW_VERSION } from "./build-info";
import { DhwConfig } from "./config/dhw-config.service";
import { readSafeServerText } from "./terminal-text";

const defaultPublicApiTimeout = Duration.seconds(15);

/** A setting that is no usable time limit falls back to the default timeout. */
const publicApiTimeout = Config.Duration("DHW_PUBLIC_API_TIMEOUT").pipe(
  Effect.filterOrFail(
    (timeout) => Duration.isFinite(timeout) && Duration.isPositive(timeout)
  ),
  Effect.orElseSucceed(() => defaultPublicApiTimeout)
);

/** The public MCP tool returned `isError: true` or the operation is unavailable. */
export class PublicApiToolError extends Data.TaggedError("PublicApiToolError")<{
  readonly message: string;
  readonly code?: string;
}> {}

/** The public API could not be reached or answered with an HTTP/transport error. */
class PublicApiRequestError extends Data.TaggedError("PublicApiRequestError")<{
  readonly message: string;
  readonly detail?: string;
}> {}

/** The public API did not answer before the configured time limit. */
class PublicApiTimeoutError extends Data.TaggedError("PublicApiTimeoutError")<{
  readonly message: string;
}> {}

type PublicApiError =
  | PublicApiToolError
  | PublicApiRequestError
  | PublicApiTimeoutError;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const extractToolErrorDetails = (result: {
  readonly content?: unknown;
  readonly structuredContent?: unknown;
}): { readonly message?: string; readonly code?: string } => {
  let code: string | undefined;
  let candidate: unknown;

  if (isRecord(result.structuredContent)) {
    const structuredError = result.structuredContent.error;
    if (isRecord(structuredError)) {
      if (typeof structuredError.code === "string") {
        code = readSafeServerText(structuredError.code);
      }
      if (typeof structuredError.message === "string") {
        candidate = structuredError.message;
      }
    }
  }

  if (candidate === undefined && Array.isArray(result.content)) {
    const texts: string[] = [];
    for (const block of result.content) {
      if (
        isRecord(block) &&
        block.type === "text" &&
        typeof block.text === "string"
      ) {
        texts.push(block.text);
      }
    }
    if (texts.length > 0) {
      candidate = texts.join(" ");
    }
  }

  const safeMessage = readSafeServerText(candidate);
  return {
    ...(safeMessage !== undefined && { message: safeMessage }),
    ...(code !== undefined && { code }),
  };
};

const safeErrorDetail = (cause: unknown): string | undefined => {
  if (cause instanceof SdkHttpError) {
    return `SdkHttpError(${cause.code}, status=${cause.status})`;
  }
  if (cause instanceof SdkError) {
    return `SdkError(${cause.code})`;
  }
  if (cause instanceof Error) {
    const code =
      "code" in cause && typeof cause.code === "string"
        ? cause.code
        : undefined;
    return code ? `${cause.name}(${code})` : cause.name;
  }
  return undefined;
};

const classifyPublicApiError = (cause: unknown): PublicApiError => {
  if (cause instanceof PublicApiToolError) return cause;
  if (cause instanceof PublicApiTimeoutError) return cause;
  if (cause instanceof PublicApiRequestError) return cause;
  if (
    (cause instanceof SdkError && cause.code === SdkErrorCode.RequestTimeout) ||
    (cause instanceof Error && cause.name === "TimeoutError")
  ) {
    return new PublicApiTimeoutError({
      message: "The Workspace public API request timed out.",
    });
  }
  if (cause instanceof SdkHttpError) {
    const detail = safeErrorDetail(cause);
    return new PublicApiRequestError({
      message: `The Workspace public API returned HTTP ${cause.status}.`,
      ...(detail !== undefined && { detail }),
    });
  }
  const detail = safeErrorDetail(cause);
  return new PublicApiRequestError({
    message: "Could not reach the Workspace public API.",
    ...(detail !== undefined && { detail }),
  });
};

/**
 * Runs `use` with the selected Workspace's anonymous public API. The staff
 * client's headers and session never enter these calls.
 */
export const usePublicApi = <A>(
  use: (client: Client, signal: AbortSignal) => Promise<A>
) =>
  Effect.gen(function* () {
    const { baseUrl } = yield* DhwConfig;
    const timeout = yield* publicApiTimeout;
    // The client doesn't pass a signal to the request that negotiates the
    // protocol. Closing the transport ends every request, whenever `use` is
    // interrupted, so nothing keeps the process running.
    return yield* Effect.acquireUseRelease(
      Effect.sync(
        () => new StreamableHTTPClientTransport(new URL("/api/mcp", baseUrl))
      ),
      (transport) =>
        Effect.tryPromise({
          try: async (signal) => {
            const client = new Client(
              { name: "dhw", version: DHW_VERSION },
              { versionNegotiation: { mode: "auto" } }
            );
            await client.connect(transport, { signal });
            return await use(client, signal);
          },
          catch: classifyPublicApiError,
        }),
      (transport) => Effect.promise(() => transport.close())
    ).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new PublicApiTimeoutError({
              message: "The Workspace public API request timed out.",
            })
          ),
      })
    );
  });

export const callPublicTool = async (
  client: Client,
  tool: {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  },
  signal: AbortSignal
) => {
  const result = await client.callTool(tool, { signal });
  if (result.isError) {
    const details = extractToolErrorDetails(result);
    throw new PublicApiToolError({
      message: details.message ?? "The public request failed.",
      ...(details.code !== undefined && { code: details.code }),
    });
  }
  return result;
};
