import { Clock, Context, Duration, Effect, Fiber, Option } from "effect";
import type { SqlClient } from "effect/sql";
import {
  ConfiguredCloudTasksPublisher,
  recoveryWakeEnabled,
} from "../shared/backend/queue/configured-cloud-tasks-publisher";
import { QueuePublisher } from "../shared/backend/queue/queue-publisher";
import {
  recoveryWake,
  wakeBucket,
} from "../shared/backend/queue/recovery-wake";

const SuppressWake = Context.Reference<boolean>(
  "workspace/SuppressRecoveryWake",
  {
    defaultValue: () => false,
  }
);

export const withoutRecoveryWake = Effect.provideService(SuppressWake, true);

/** A fork belongs to the outer transaction, even if a savepoint or the
 * statement's timeout fiber started it. Never publish via a request collector. */
const FirstWrite = Context.Reference<Effect.Effect<void> | undefined>(
  "workspace/FirstWrite",
  { defaultValue: () => undefined }
);

export const makeWriteWake = (
  publisher: QueuePublisher["Service"],
  time = Clock.currentTimeMillis
) => {
  let accepted = 0;
  const arm = time.pipe(
    Effect.flatMap((now) => {
      const dueBucket = wakeBucket(now, now + 90_000);
      if (accepted === dueBucket) return Effect.succeed(accepted);
      return publisher
        .publish(recoveryWake.publication({ now, dueBucket, generation: 0 }))
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              accepted = dueBucket;
            })
          ),
          Effect.as(dueBucket)
        );
    }),
    Effect.timeout(Duration.millis(500)),
    Effect.catchCause(() =>
      Effect.logWarning("Recovery wake publication failed").pipe(Effect.as(0))
    )
  );

  const withTransaction = (
    client: SqlClient.Base
  ): SqlClient.Base["withTransaction"] =>
    Effect.fnUntraced(function* <A, E, R>(body: Effect.Effect<A, E, R>) {
      if (
        Option.isSome(yield* Effect.serviceOption(client.transactionService)) ||
        (yield* SuppressWake)
      ) {
        return yield* client.withTransaction(body);
      }
      const scope = yield* Effect.scope;
      let pending: Fiber.Fiber<number> | undefined;
      let retry = false;
      const start = Effect.gen(function* () {
        pending ??= yield* Effect.forkIn(arm, scope, {
          startImmediately: true,
        });
      });
      const beforeCommit = Effect.gen(function* () {
        if (!pending) return;
        const due = yield* Fiber.join(pending);
        // Keep headroom for COMMIT itself when a long transaction outlives
        // its original task or finishes just as that task becomes runnable.
        retry =
          due === 0 || (due <= (yield* time) + 30_000 && (yield* arm) === 0);
      });
      return yield* client
        .withTransaction(
          body.pipe(
            Effect.provideService(FirstWrite, start),
            Effect.tap(() => beforeCommit)
          )
        )
        .pipe(
          // Cloud Run may suspend CPU after the response. This second try is
          // best effort. Scheduled sweeps cover it if it never runs.
          Effect.tap(() =>
            retry
              ? Effect.forkDetach(arm, { startImmediately: true })
              : Effect.void
          )
        );
    }, Effect.scoped);

  return {
    withTransaction,
    write: <A, E, R>(
      client: SqlClient.Base,
      statement: Effect.Effect<A, E, R>,
      ordinary: Effect.Effect<A, E, R>
    ) =>
      Effect.gen(function* () {
        if (yield* SuppressWake) return yield* ordinary;
        const start = yield* FirstWrite;
        if (start) return yield* Effect.andThen(start, statement);
        // Autocommit would expose the write before we could join publication.
        return yield* withTransaction(client)(
          Effect.flatMap(FirstWrite, (first) =>
            Effect.andThen(first ?? Effect.void, statement)
          )
        );
      }),
  };
};

export type WriteWake = ReturnType<typeof makeWriteWake>;

export const configuredWriteWake = Effect.gen(function* () {
  if (!(yield* recoveryWakeEnabled)) return undefined;
  return makeWriteWake(yield* QueuePublisher);
}).pipe(Effect.provide(ConfiguredCloudTasksPublisher));

// SQL keywords outside quoted identifiers, strings and comments. Keep the
// preceding tokens to distinguish row locks from UPDATE, including inside CTEs.
export const writesRows = (sql: string) => {
  const tokens = sql.matchAll(
    /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|\$(\w*)\$[\s\S]*?\$\1\$|[a-z_][\w$]*/gi
  );
  let lock = "";
  for (const [token] of tokens) {
    if (token.startsWith("-") || token.startsWith("/")) continue;
    const word = token.toLowerCase();
    if (
      word === "insert" ||
      word === "delete" ||
      word === "merge" ||
      word === "truncate" ||
      (word === "update" && lock !== "for" && lock !== "for no key")
    )
      return true;
    if (word === "for") lock = word;
    else if (lock === "for" && word === "no") lock = "for no";
    else if (lock === "for no" && word === "key") lock = "for no key";
    else lock = "";
  }
  return false;
};
