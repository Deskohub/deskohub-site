import { Effect, Schedule } from "effect";

/** Half a second, doubling up to half a minute. */
const chunkRetrySchedule = Schedule.min([
  Schedule.exponential("500 millis"),
  Schedule.spaced("30 seconds"),
]);

/**
 * Loads a module the web bundle splits into its own file, trying again when
 * the download fails (Expo's loader forgets a failed file). Native bundles
 * hold every module, so there it only defers evaluating it. It retries for as
 * long as the page lives unless `retries` limits it or `wanted` turns false.
 */
export const loadChunk = <Module>(
  importChunk: () => Promise<Module>,
  {
    retries,
    wanted = () => true,
  }: { readonly retries?: number; readonly wanted?: () => boolean } = {}
): Promise<Module> =>
  Effect.runPromise(
    Effect.tryPromise(importChunk).pipe(
      Effect.retry({
        schedule: chunkRetrySchedule,
        while: wanted,
        ...(retries === undefined ? {} : { times: retries }),
      })
    )
  );
