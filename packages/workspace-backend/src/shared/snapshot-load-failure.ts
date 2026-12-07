import { Data } from "effect";

/** A shared snapshot loader rejected instead of returning its value. */
export class SharedSnapshotLoadFailure extends Data.TaggedError(
  "SharedSnapshotLoadFailure"
)<{
  readonly service: string;
  readonly operation: string;
  readonly cause: unknown;
}> {}
