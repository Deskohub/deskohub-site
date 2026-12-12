import { Effect } from "effect";
import type { OtaUpdateReloadSource } from "./ota-update";

/** Keep the final die landing on screen until Expo replaces the JS runtime.
 * An interrupted or failed restart returns control to the launch gate. */
export function createLaunchRestart() {
  let pending: (() => void) | undefined;
  const listeners = new Set<() => void>();
  const publish = (next: (() => void) | undefined) => {
    pending = next;
    for (const listener of listeners) listener();
  };
  const land = Effect.callback<void>((resume) => {
    const finish = () => resume(Effect.void);
    publish(finish);
    return Effect.sync(() => {
      if (pending === finish) publish(undefined);
    });
  }).pipe(Effect.timeoutOption("1500 millis"));
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get: () => pending,
    wrap: (source: OtaUpdateReloadSource): OtaUpdateReloadSource => ({
      reloadAsync: (options) =>
        Effect.runPromise(
          land.pipe(
            Effect.andThen(
              Effect.tryPromise(() => source.reloadAsync(options))
            ),
            Effect.onError(() => Effect.sync(() => publish(undefined)))
          )
        ),
    }),
  };
}
export const launchRestart = createLaunchRestart();
