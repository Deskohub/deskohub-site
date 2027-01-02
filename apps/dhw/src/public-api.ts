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
import { readSafeServerReason, rememberSentValue } from "./error-reporting";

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
  readonly operation?: string;
}> {}

/** The public API could not be reached or answered with an HTTP/transport error. */
class PublicApiRequestError extends Data.TaggedError("PublicApiRequestError")<{
  readonly message: string;
  readonly status?: number;
  readonly operation?: string;
}> {}

/** The public API did not answer before the configured time limit. */
class PublicApiTimeoutError extends Data.TaggedError("PublicApiTimeoutError")<{
  readonly message: string;
  readonly operation?: string;
}> {}

type PublicApiError =
  | PublicApiToolError
  | PublicApiRequestError
  | PublicApiTimeoutError;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const extractToolErrorMessage = (result: {
  readonly content?: unknown;
  readonly structuredContent?: unknown;
}): string | undefined => {
  let candidate: unknown;

  if (isRecord(result.structuredContent)) {
    const structuredError = result.structuredContent.error;
    if (
      isRecord(structuredError) &&
      typeof structuredError.message === "string"
    ) {
      candidate = structuredError.message;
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

  return readSafeServerReason(candidate);
};

const classifyPublicApiError =
  (operation: string) =>
  (cause: unknown): PublicApiError => {
    if (cause instanceof PublicApiToolError) return cause;
    if (cause instanceof PublicApiTimeoutError) return cause;
    if (cause instanceof PublicApiRequestError) return cause;
    if (
      (cause instanceof SdkError &&
        cause.code === SdkErrorCode.RequestTimeout) ||
      (cause instanceof Error && cause.name === "TimeoutError")
    ) {
      return new PublicApiTimeoutError({
        message: "The Workspace public API request timed out.",
        operation,
      });
    }
    if (cause instanceof SdkHttpError) {
      return new PublicApiRequestError({
        message: `The Workspace public API returned HTTP ${cause.status}.`,
        status: cause.status,
        operation,
      });
    }
    return new PublicApiRequestError({
      message: "Could not reach the Workspace public API.",
      operation,
    });
  };

/**
 * Runs `use` with the selected Workspace's anonymous public API. The staff
 * client's headers and session never enter these calls.
 */
export const usePublicApi = <A>(
  operation: string,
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
          catch: classifyPublicApiError(operation),
        }),
      (transport) => Effect.promise(() => transport.close())
    ).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new PublicApiTimeoutError({
              message: "The Workspace public API request timed out.",
              operation,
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
  signal: AbortSignal,
  operation?: string
) => {
  rememberSentValue(tool.arguments);
  const result = await client.callTool(tool, { signal });
  if (result.isError) {
    throw new PublicApiToolError({
      message: extractToolErrorMessage(result) ?? "The public request failed.",
      ...(operation !== undefined && { operation }),
    });
  }
  return result;
};
