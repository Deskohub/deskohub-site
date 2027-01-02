import { Clock, Duration, Effect, Schema } from "effect";
import { defineQueueTopic } from "./queue-topic";

const minute = 60_000;
const horizon = 30 * 24 * 60 * minute;
export const wakeDispatchSeconds = 1800;

const message = Schema.Struct({
  version: Schema.Literal(1),
  dueBucket: Schema.Int.check(Schema.isGreaterThan(0)),
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export const recoveryWake = defineQueueTopic({
  topic: "workspace-recovery-wake",
  label: "Recovery wake",
  message: Schema.toStandardSchemaV1(message),
  publish: ({
    now,
    dueBucket,
    generation,
  }: {
    now: number;
    dueBucket: number;
    generation: number;
  }) => ({
    message: { version: 1 as const, dueBucket, generation },
    key: `recovery-wake:${dueBucket}`,
    delay: Duration.millis(dueBucket - now),
  }),
});

// Always name a future minute, even on redelivery. A task name can remain
// unavailable for a day after the task ran. Generation is diagnostic only.
export const wakeBucket = (now: number, due: number) =>
  Math.min(
    Math.floor((now + horizon) / minute),
    Math.ceil(Math.max(now + 10_000, due) / minute)
  ) * minute;

export const publishSuccessor = (due: number, generation: number) =>
  Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) => {
      const dueBucket = wakeBucket(now, due);
      return recoveryWake
        .publish({ now, dueBucket, generation: generation + 1 })
        .pipe(Effect.as(dueBucket));
    })
  );
