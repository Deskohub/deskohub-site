import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { and, asc, count, eq, isNotNull, lte, sql } from "drizzle-orm";
import { Context, Data, Duration, Effect, Layer, Option } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../db/database.service";
import { excludedColumn } from "../../../db/excluded-column";
import {
  analyticsPersonAnonymisations as anonymisations,
  customerAccounts,
} from "../../../db/schema";
import {
  type DatabaseQueryError,
  findSqlState,
} from "../../../db/sql-constraint";

/**
 * Records that the account's PostHog person is to be deleted. It commits or
 * rolls back with the deletion or opt-out that asks for it. A repeated
 * request replaces the one still waiting and is due at once.
 */
export const recordPersonAnonymisation = Effect.fnUntraced(function* (
  accountId: CustomerAccountId,
  requestedAt: Temporal.Instant
) {
  const { db } = yield* WorkspaceTransaction;
  yield* db
    .insert(anonymisations)
    .values({ accountId, requestedAt, nextAttemptAt: requestedAt })
    .onConflictDoUpdate({
      target: anonymisations.accountId,
      set: {
        requestId: excludedColumn(anonymisations.requestId),
        requestedAt: excludedColumn(anonymisations.requestedAt),
        nextAttemptAt: excludedColumn(anonymisations.nextAttemptAt),
        attemptCount: 0,
      },
    });
});

/**
 * The anonymisation requests could not be read or written. It carries no
 * cause, because a query error lists its parameters, the account ID included.
 */
export class PersonAnonymisationRequestsUnavailable extends Data.TaggedError(
  "PersonAnonymisationRequestsUnavailable"
)<{
  readonly operation: "claim" | "finish" | "read";
  readonly sqlState: string | undefined;
}> {}

/** One attempt at a request, which no other run makes until it is due again. */
export interface PersonAnonymisationClaim {
  readonly accountId: CustomerAccountId;
  readonly requestId: string;
  /** The attempts made, this one included. */
  readonly attemptCount: number;
}

interface IPersonAnonymisationRequests {
  /**
   * Takes the longest due request and schedules its next attempt, so one cut
   * off mid-way is repeated. Concurrent runs never take the same request.
   */
  readonly claimNext: (
    now: Temporal.Instant
  ) => Effect.Effect<
    Option.Option<PersonAnonymisationClaim>,
    PersonAnonymisationRequestsUnavailable
  >;
  /** Forgets the claimed request, unless the account has made a later one. */
  readonly finish: (
    claim: PersonAnonymisationClaim
  ) => Effect.Effect<void, PersonAnonymisationRequestsUnavailable>;
  /** Whether the account is deleted, so no consent can keep its person. */
  readonly isAccountDeleted: (
    accountId: CustomerAccountId
  ) => Effect.Effect<boolean, PersonAnonymisationRequestsUnavailable>;
  /** How many requests are unfinished, due or not. */
  readonly countWaiting: Effect.Effect<
    number,
    PersonAnonymisationRequestsUnavailable
  >;
}

/**
 * The wait after attempt number `attempt`: ten minutes, doubling up to six
 * hours. The first wait outlasts a run, so it also keeps a claimed request
 * from a second run while the first still works on it.
 */
const retryDelay = (attempt: number) =>
  Duration.min(
    Duration.minutes(10 * 2 ** Math.min(attempt - 1, 10)),
    Duration.hours(6)
  );

const unavailable =
  (operation: PersonAnonymisationRequestsUnavailable["operation"]) =>
  (error: DatabaseQueryError) =>
    new PersonAnonymisationRequestsUnavailable({
      operation,
      sqlState: Option.getOrUndefined(findSqlState(error)),
    });

/** The accounts whose PostHog person is still to be deleted. */
export class PersonAnonymisationRequests extends Context.Service<
  PersonAnonymisationRequests,
  IPersonAnonymisationRequests
>()("@deskohub-workspace/account/PersonAnonymisationRequests") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;

      const claimNext = Effect.fn("PersonAnonymisationRequests.claimNext")(
        (now: Temporal.Instant) =>
          transaction(
            Effect.gen(function* () {
              const [due] = yield* db
                .select({
                  accountId: anonymisations.accountId,
                  attemptCount: anonymisations.attemptCount,
                })
                .from(anonymisations)
                .where(lte(anonymisations.nextAttemptAt, now))
                .orderBy(
                  asc(anonymisations.nextAttemptAt),
                  asc(anonymisations.accountId)
                )
                .limit(1)
                .for("update", { skipLocked: true });
              if (!due) return Option.none();
              const attemptCount = due.attemptCount + 1;
              const [claimed] = yield* db
                .update(anonymisations)
                .set({
                  attemptCount,
                  nextAttemptAt: now.add({
                    milliseconds: Duration.toMillis(retryDelay(attemptCount)),
                  }),
                })
                .where(eq(anonymisations.accountId, due.accountId))
                .returning({
                  accountId: anonymisations.accountId,
                  requestId: anonymisations.requestId,
                  attemptCount: anonymisations.attemptCount,
                });
              return Option.fromUndefinedOr(claimed);
            })
          ),
        Effect.mapError(unavailable("claim"))
      );

      const finish = Effect.fn("PersonAnonymisationRequests.finish")(
        ({ accountId, requestId }: PersonAnonymisationClaim) =>
          db
            .delete(anonymisations)
            .where(
              and(
                eq(anonymisations.accountId, accountId),
                eq(anonymisations.requestId, requestId)
              )
            )
            .pipe(Effect.asVoid),
        Effect.mapError(unavailable("finish"))
      );

      const isAccountDeleted = Effect.fn(
        "PersonAnonymisationRequests.isAccountDeleted"
      )(
        (accountId: CustomerAccountId) =>
          db
            .select({ found: sql`1` })
            .from(customerAccounts)
            .where(
              and(
                eq(customerAccounts.id, accountId),
                isNotNull(customerAccounts.deletedAt)
              )
            )
            .pipe(Effect.map((rows) => rows.length > 0)),
        Effect.mapError(unavailable("read"))
      );

      const countWaiting = db
        .select({ waiting: count() })
        .from(anonymisations)
        .pipe(
          Effect.map(([row]) => row?.waiting ?? 0),
          Effect.mapError(unavailable("read"))
        );

      return {
        claimNext,
        finish,
        isAccountDeleted,
        countWaiting,
      } satisfies IPersonAnonymisationRequests;
    })
  );
}
