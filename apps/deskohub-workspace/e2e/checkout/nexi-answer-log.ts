import { Effect } from "effect";
import { queryPreviewLogLines } from "../account/vercel-log-retrieval";
import type { WorkspaceE2EConfig } from "../config";
import { pollUntil } from "../polling";

/** Logs reach Vercel's history a few seconds after the request. */
const logDeliveryMs = 30_000;
const logPollIntervalMs = 3_000;

/**
 * What a line the app logged says about Nexi's failed answer, if anything.
 * Only a 5xx without an error code or a reason is Nexi's own failure: both can
 * name something wrong with the request, even in a 5xx. The app names a reason
 * only when it recognises one, and no code but `GW` and `PS`, so a 5xx with
 * another code and no such reason still reads as Nexi's own.
 */
export const classifyNexiAnswer = (message: string) => {
  const status = message.match(/\\*"statusCode\\*":([45])\d\d\b/)?.[1];
  if (!status) return undefined;
  return status === "5" && !/(?:errorCode|\\*"reason)\\*":/i.test(message)
    ? ("unavailable" as const)
    : ("refused" as const);
};

type PreviewLogLine = {
  readonly message: string;
  readonly requestId: string;
};

/**
 * Reads the preview's log lines of the requests that contain `search` until
 * one proves something. `undefined` when none does in time.
 */
export const findInPreviewLog = <A>(
  access: NonNullable<WorkspaceE2EConfig["previewLogs"]>,
  {
    prove,
    search,
    since,
    waitMs = logDeliveryMs,
  }: {
    readonly prove: (line: PreviewLogLine) => A | undefined;
    readonly search: string;
    readonly since: Temporal.Instant;
    readonly waitMs?: number | undefined;
  }
) =>
  pollUntil(
    queryPreviewLogLines(
      access,
      search,
      // The clocks of the runner and the database may differ from Vercel's.
      new Date(since.epochMilliseconds - 60_000),
      waitMs
    ).pipe(
      Effect.map((lines) =>
        lines.map(prove).find((proof) => proof !== undefined)
      ),
      // An unreadable log proves nothing; the next read may.
      Effect.orElseSucceed(() => undefined)
    ),
    {
      intervalMs: logPollIntervalMs,
      label: "log of Nexi's answer",
      timeoutMs: waitMs,
    }
  ).pipe(Effect.orElseSucceed(() => undefined));
