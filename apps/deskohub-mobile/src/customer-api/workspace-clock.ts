import { Context, Effect, Layer, Option, Ref } from "effect";
import {
  currentMoment,
  type Moment,
  millisBetween,
} from "../platform/elapsed-time";

/** The Workspace's time at one moment on the device. */
interface Reading {
  readonly workspaceMillis: number;
  readonly readAt: Moment;
}

/** What an answer about a held order says of the hold's end. */
interface HoldEnd {
  readonly holdExpiresAt?: string | undefined;
  readonly holdRemainingSeconds?: number | undefined;
}

// Answers that hold nothing (a refusal, a paid order) say nothing of it.
const readingOf = (answer: object, readAt: Moment): Option.Option<Reading> => {
  const { holdExpiresAt, holdRemainingSeconds }: HoldEnd = answer;
  if (holdExpiresAt === undefined || holdRemainingSeconds === undefined) {
    return Option.none();
  }
  return Option.some({
    workspaceMillis: Date.parse(holdExpiresAt) - holdRemainingSeconds * 1000,
    readAt,
  });
};

interface IWorkspaceClock {
  /** Takes the Workspace's time from an answer that says how long it holds an order. */
  readonly learn: (answer: object) => Effect.Effect<void>;
  /**
   * The Workspace's time, in epoch milliseconds: what its last answer said,
   * plus the time that passed since. Until an answer says it, and with a
   * Workspace that doesn't, the device's own.
   */
  readonly now: Effect.Effect<number>;
}

const makeWorkspaceClock = Effect.map(
  Ref.make(Option.none<Reading>()),
  (last): IWorkspaceClock => ({
    learn: (answer) =>
      Effect.flatMap(currentMoment, (readAt) =>
        Ref.update(last, (known) =>
          Option.orElse(readingOf(answer, readAt), () => known)
        )
      ),
    now: Effect.Do.pipe(
      Effect.bind("moment", () => currentMoment),
      Effect.bind("reading", () => Ref.get(last)),
      Effect.map(({ moment, reading }) =>
        Option.match(reading, {
          onNone: () => moment.wallMillis,
          onSome: ({ workspaceMillis, readAt }) =>
            workspaceMillis + millisBetween(readAt, moment),
        })
      )
    ),
  })
);

/**
 * Counts holds down by the Workspace's time, since the device's clock may be
 * wrong or change. Kept in memory only. It decides nothing: a count at zero
 * asks the Workspace, which alone says whether a hold ended.
 */
export class WorkspaceClock extends Context.Service<
  WorkspaceClock,
  IWorkspaceClock
>()("WorkspaceClock") {
  static Default = Layer.effect(this, makeWorkspaceClock);
}

/** The Workspace's time now, in epoch milliseconds. */
export const workspaceNow = Effect.flatMap(
  Effect.service(WorkspaceClock),
  (clock) => clock.now
);

/** Lets the clock learn from a request's answer. */
export const learnsWorkspaceTime = <A extends object, E, R>(
  request: Effect.Effect<A, E, R>
) =>
  Effect.tap(request, (answer) =>
    Effect.flatMap(Effect.service(WorkspaceClock), (clock) =>
      clock.learn(answer)
    )
  );
