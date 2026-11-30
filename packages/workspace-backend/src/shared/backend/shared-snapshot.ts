import { Effect } from "effect";
import { SharedSnapshotLoadFailure } from "../snapshot-load-failure";

/**
 * Reads a shared snapshot loader. Reference the loader only inside `load`:
 * the `"use cache"` compiler assigns it after module evaluation.
 */
export const fromSharedSnapshot = <A>({
  service,
  operation,
  load,
}: {
  readonly service: string;
  readonly operation: string;
  readonly load: () => Promise<A>;
}) =>
  Effect.tryPromise({
    try: load,
    catch: (cause) =>
      new SharedSnapshotLoadFailure({ service, operation, cause }),
  });
