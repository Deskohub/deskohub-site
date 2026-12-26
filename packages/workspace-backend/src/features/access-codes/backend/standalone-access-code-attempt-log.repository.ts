import type { IgloohomeDeviceId } from "@deskohub/igloohome";
import type {
  AdministrationProviderCredentialId,
  AdministrationStandaloneAccessCodeAttemptId,
  AdministrationStandaloneAccessCodeCleanupTarget,
  AdministrationStandaloneAccessCodeName,
  AdministrationWorkspaceSiteLocalWholeHourDateTime,
} from "@deskohub/workspace-admin-api";
import type {
  StandaloneAccessCodeFailureCode,
  StandaloneAccessCodeProviderVariance,
  StandaloneAccessCodeTerminalEventKind,
} from "@deskohub/workspace-domain/features/access-codes/standalone-access-code";
import {
  standaloneAccessCodeProviderVariances,
  standaloneAccessCodeTerminalEventKinds,
} from "@deskohub/workspace-domain/features/access-codes/standalone-access-code";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { AdministratorAccountActor } from "@deskohub/workspace-domain/features/administrators/account-role";
import type { AdministrationSource } from "@deskohub/workspace-domain/features/administrators/administration-source";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  Array as Arr,
  Context,
  Data,
  Effect,
  Layer,
  Match,
  Result,
} from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import type { StandaloneAccessCodeAttemptEventRow } from "../../../db/schema";
import { standaloneAccessCodeAttemptEvents as events } from "../../../db/schema";
import { quotedSqlList } from "../../../db/schema/sql-list";
import { WorkspaceLocks } from "../../../db/workspace-locks";

export interface StandaloneAccessCodeAttempt {
  readonly attemptId: AdministrationStandaloneAccessCodeAttemptId;
  readonly actor: AdministratorAccountActor;
  readonly source: AdministrationSource;
  readonly name: AdministrationStandaloneAccessCodeName;
  readonly deviceId: IgloohomeDeviceId;
  readonly startsAtLocal: AdministrationWorkspaceSiteLocalWholeHourDateTime;
  readonly endsAtLocal: AdministrationWorkspaceSiteLocalWholeHourDateTime;
  readonly startsAt: Temporal.Instant;
  readonly endsAt: Temporal.Instant;
}

/**
 * Who an attempt event records. Events written before administrator
 * accounts carry only the Basic-auth username.
 */
type AttemptEventActor = Pick<
  StandaloneAccessCodeAttemptEventRow,
  "actor" | "actorAccountId" | "actorAccountEmail"
>;

const toAttemptEventActor = (
  actor: AdministratorAccountActor
): AttemptEventActor => ({
  actor: null,
  actorAccountId: actor.accountId,
  actorAccountEmail: actor.email,
});

export interface StandaloneAccessCodeCreatedAttemptTerminal {
  readonly name: AdministrationStandaloneAccessCodeName;
  readonly startsAtLocal: AdministrationWorkspaceSiteLocalWholeHourDateTime;
  readonly endsAtLocal: AdministrationWorkspaceSiteLocalWholeHourDateTime;
  readonly providerCredentialId: AdministrationProviderCredentialId;
  readonly occurredAt: Temporal.Instant;
}

export type StandaloneAccessCodeAttemptTerminalResolution =
  | {
      readonly kind: "created";
      readonly terminal: StandaloneAccessCodeCreatedAttemptTerminal;
    }
  | {
      readonly kind: "rejected";
      readonly failureCode: StandaloneAccessCodeFailureCode;
    }
  | {
      readonly kind: "ambiguous";
      readonly failureCode: StandaloneAccessCodeFailureCode;
    };

type StandaloneAccessCodeAttemptClaim =
  | StandaloneAccessCodeAttemptTerminalResolution
  | {
      readonly kind: "claimed";
      readonly variance: StandaloneAccessCodeProviderVariance;
    }
  | { readonly kind: "in-progress" }
  | {
      readonly kind: "cleanup-required";
      readonly cleanupTarget: AdministrationStandaloneAccessCodeCleanupTarget;
    }
  | { readonly kind: "reconciled" }
  | { readonly kind: "mismatch" }
  | { readonly kind: "exhausted" };

type StandaloneAccessCodeAppendTerminalResult =
  | { readonly kind: "appended" }
  | {
      readonly kind: "already-terminal";
      readonly terminal: StandaloneAccessCodeAttemptTerminalResolution;
    };

export class StandaloneAccessCodeAttemptLogStorageError extends Data.TaggedError(
  "StandaloneAccessCodeAttemptLogStorageError"
)<{
  readonly operation: "claim" | "append_terminal";
  readonly attemptId: AdministrationStandaloneAccessCodeAttemptId;
  readonly message: string;
  readonly cause?: unknown;
}> {}

type ClaimInput = {
  readonly attempt: StandaloneAccessCodeAttempt;
  readonly claimedAt: Temporal.Instant;
  readonly staleBefore: Temporal.Instant;
  readonly providerCredentialRemovedAttemptId?: AdministrationStandaloneAccessCodeAttemptId;
};

export interface IStandaloneAccessCodeAttemptLogRepository {
  readonly claim: (
    input: ClaimInput
  ) => Effect.Effect<
    StandaloneAccessCodeAttemptClaim,
    StandaloneAccessCodeAttemptLogStorageError
  >;
  readonly appendTerminal: (input: {
    readonly attempt: StandaloneAccessCodeAttempt;
    readonly variance: StandaloneAccessCodeProviderVariance;
    readonly eventKind: StandaloneAccessCodeTerminalEventKind;
    readonly occurredAt: Temporal.Instant;
    readonly providerCredentialId?: AdministrationProviderCredentialId;
    readonly providerStatusCode?: number;
    readonly failureCode?: StandaloneAccessCodeFailureCode;
  }) => Effect.Effect<
    StandaloneAccessCodeAppendTerminalResult,
    StandaloneAccessCodeAttemptLogStorageError
  >;
}

export class StandaloneAccessCodeAttemptLogRepository extends Context.Service<
  StandaloneAccessCodeAttemptLogRepository,
  IStandaloneAccessCodeAttemptLogRepository
>()(
  "@deskohub-workspace/access-codes/StandaloneAccessCodeAttemptLogRepository"
) {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;

      const deviceWindowKey = (attempt: StandaloneAccessCodeAttempt) =>
        `${attempt.deviceId}|${attempt.startsAt.toString()}|${attempt.endsAt.toString()}`;

      const lockDeviceWindow = (attempt: StandaloneAccessCodeAttempt) =>
        WorkspaceLocks.standaloneAccessCodeDevice(deviceWindowKey(attempt));

      const findStartedEvent = (
        attemptId: AdministrationStandaloneAccessCodeAttemptId
      ) =>
        db
          .select()
          .from(events)
          .where(
            and(
              eq(events.attemptId, attemptId),
              eq(events.eventKind, "started")
            )
          )
          .limit(1);

      const findTerminalEvent = (
        attemptId: AdministrationStandaloneAccessCodeAttemptId
      ) =>
        db
          .select()
          .from(events)
          .where(
            and(
              eq(events.attemptId, attemptId),
              inArray(events.eventKind, [
                ...standaloneAccessCodeTerminalEventKinds,
              ])
            )
          )
          .limit(1);

      const matchesAttempt = (
        event: {
          readonly actorAccountId: CustomerAccountId | null;
          readonly source: AdministrationSource;
          readonly name: AdministrationStandaloneAccessCodeName;
          readonly deviceId: IgloohomeDeviceId;
          readonly startsAt: Temporal.Instant;
          readonly endsAt: Temporal.Instant;
        },
        attempt: StandaloneAccessCodeAttempt
      ) =>
        event.actorAccountId === attempt.actor.accountId &&
        event.source === attempt.source &&
        event.name === attempt.name &&
        event.deviceId === attempt.deviceId &&
        event.startsAt.equals(attempt.startsAt) &&
        event.endsAt.equals(attempt.endsAt);

      const insertStartedEvent = (input: {
        readonly attempt: StandaloneAccessCodeAttempt;
        readonly variance: StandaloneAccessCodeProviderVariance;
        readonly claimedAt: Temporal.Instant;
      }) =>
        db
          .insert(events)
          .values({
            attemptId: input.attempt.attemptId,
            eventKind: "started",
            ...toAttemptEventActor(input.attempt.actor),
            source: input.attempt.source,
            name: input.attempt.name,
            deviceId: input.attempt.deviceId,
            startsAtLocal: input.attempt.startsAtLocal,
            endsAtLocal: input.attempt.endsAtLocal,
            startsAt: input.attempt.startsAt,
            endsAt: input.attempt.endsAt,
            variance: input.variance,
            providerCredentialId: null,
            providerStatusCode: null,
            failureCode: null,
            occurredAt: input.claimedAt,
          })
          .onConflictDoNothing({
            target: [events.attemptId],
            where: sql`${events.eventKind} = 'started'`,
          })
          .returning({ id: events.id });

      const insertTerminalEvent = (input: {
        readonly attempt: Omit<StandaloneAccessCodeAttempt, "actor">;
        readonly actor: AttemptEventActor;
        readonly variance: StandaloneAccessCodeProviderVariance;
        readonly eventKind: StandaloneAccessCodeTerminalEventKind;
        readonly occurredAt: Temporal.Instant;
        readonly providerCredentialId: AdministrationProviderCredentialId | null;
        readonly providerStatusCode: number | null;
        readonly failureCode: StandaloneAccessCodeFailureCode | null;
      }) =>
        db
          .insert(events)
          .values({
            attemptId: input.attempt.attemptId,
            eventKind: input.eventKind,
            ...input.actor,
            source: input.attempt.source,
            name: input.attempt.name,
            deviceId: input.attempt.deviceId,
            startsAtLocal: input.attempt.startsAtLocal,
            endsAtLocal: input.attempt.endsAtLocal,
            startsAt: input.attempt.startsAt,
            endsAt: input.attempt.endsAt,
            variance: input.variance,
            providerCredentialId: input.providerCredentialId,
            providerStatusCode: input.providerStatusCode,
            failureCode: input.failureCode,
            occurredAt: input.occurredAt,
          })
          .onConflictDoNothing({
            target: [events.attemptId],
            where: sql`${events.eventKind} in (${quotedSqlList([...standaloneAccessCodeTerminalEventKinds])})`,
          })
          .returning({ id: events.id });

      const occupiedVariances = Effect.fn(function* (
        attempt: StandaloneAccessCodeAttempt
      ) {
        const startedEvents = yield* db
          .select({
            attemptId: events.attemptId,
            variance: events.variance,
          })
          .from(events)
          .where(
            and(
              eq(events.deviceId, attempt.deviceId),
              eq(events.startsAt, attempt.startsAt),
              eq(events.endsAt, attempt.endsAt),
              eq(events.eventKind, "started")
            )
          );
        if (startedEvents.length === 0) return [];

        const freedAttempts = yield* db
          .selectDistinct({ attemptId: events.attemptId })
          .from(events)
          .where(
            and(
              inArray(
                events.attemptId,
                startedEvents.map((event) => event.attemptId)
              ),
              inArray(events.eventKind, ["rejected", "reconciled"])
            )
          );
        const freedAttemptIds = new Set(
          freedAttempts.map((event) => event.attemptId)
        );

        return [
          ...new Set(
            startedEvents
              .filter((event) => !freedAttemptIds.has(event.attemptId))
              .map((event) => event.variance)
          ),
        ];
      });

      const unreconciledAmbiguousAttempts = Effect.fn(function* (input: {
        readonly attempt: StandaloneAccessCodeAttempt;
        readonly staleBefore: Temporal.Instant;
      }) {
        const startedEvents = yield* db
          .select()
          .from(events)
          .where(
            and(
              eq(events.deviceId, input.attempt.deviceId),
              eq(events.startsAt, input.attempt.startsAt),
              eq(events.endsAt, input.attempt.endsAt),
              eq(events.eventKind, "started")
            )
          );
        if (startedEvents.length === 0) return [];

        const [terminalEvents, reconciledEvents] = yield* Effect.all([
          db
            .select({
              attemptId: events.attemptId,
              eventKind: events.eventKind,
            })
            .from(events)
            .where(
              and(
                inArray(
                  events.attemptId,
                  startedEvents.map((event) => event.attemptId)
                ),
                inArray(
                  events.eventKind,
                  standaloneAccessCodeTerminalEventKinds
                )
              )
            ),
          db
            .select({ attemptId: events.attemptId })
            .from(events)
            .where(
              and(
                inArray(
                  events.attemptId,
                  startedEvents.map((event) => event.attemptId)
                ),
                eq(events.eventKind, "reconciled")
              )
            ),
        ]);
        const ambiguousAttemptIds = new Set(
          terminalEvents
            .filter(({ eventKind }) => eventKind === "ambiguous")
            .map(({ attemptId }) => attemptId)
        );
        const terminalAttemptIds = new Set(
          terminalEvents.map(({ attemptId }) => attemptId)
        );
        const reconciledAttemptIds = new Set(
          reconciledEvents.map((event) => event.attemptId)
        );

        const unresolvedCandidates = startedEvents.flatMap((event) => {
          if (reconciledAttemptIds.has(event.attemptId)) return [];
          if (ambiguousAttemptIds.has(event.attemptId)) {
            return [{ prior: event, staleStarted: false }];
          }
          const isStale =
            Temporal.Instant.compare(event.occurredAt, input.staleBefore) <= 0;
          if (isStale && !terminalAttemptIds.has(event.attemptId)) {
            return [{ prior: event, staleStarted: true }];
          }
          return [];
        });
        const byOccurrenceThenAttemptId = (
          left: { readonly prior: StandaloneAccessCodeAttemptEventRow },
          right: { readonly prior: StandaloneAccessCodeAttemptEventRow }
        ) => {
          const byOccurrence = Temporal.Instant.compare(
            left.prior.occurredAt,
            right.prior.occurredAt
          );
          if (byOccurrence !== 0) return byOccurrence;
          if (left.prior.attemptId === right.prior.attemptId) return 0;
          return left.prior.attemptId < right.prior.attemptId ? -1 : 1;
        };
        return unresolvedCandidates.sort(byOccurrenceThenAttemptId);
      });

      const insertReconciledEvent = (input: {
        readonly attempt: StandaloneAccessCodeAttempt;
        readonly prior: StandaloneAccessCodeAttemptEventRow;
        readonly occurredAt: Temporal.Instant;
      }) =>
        db
          .insert(events)
          .values({
            attemptId: input.prior.attemptId,
            eventKind: "reconciled",
            ...toAttemptEventActor(input.attempt.actor),
            source: input.attempt.source,
            name: input.prior.name,
            deviceId: input.prior.deviceId,
            startsAtLocal: input.prior.startsAtLocal,
            endsAtLocal: input.prior.endsAtLocal,
            startsAt: input.prior.startsAt,
            endsAt: input.prior.endsAt,
            variance: input.prior.variance,
            providerCredentialId: null,
            providerStatusCode: null,
            failureCode: null,
            occurredAt: input.occurredAt,
          })
          .onConflictDoNothing({
            target: [events.attemptId],
            where: sql`${events.eventKind} = 'reconciled'`,
          })
          .returning({ id: events.id });

      const resolveTerminalEvent = (
        terminal: StandaloneAccessCodeAttemptEventRow
      ):
        | StandaloneAccessCodeAttemptTerminalResolution
        | {
            readonly kind: "in-progress";
          } =>
        Match.value(terminal.eventKind).pipe(
          Match.when("created", () => {
            if (terminal.providerCredentialId === null) {
              return {
                kind: "ambiguous",
                failureCode: "standalone_attempt_stale",
              } as const;
            }
            return {
              kind: "created",
              terminal: {
                name: terminal.name,
                startsAtLocal: terminal.startsAtLocal,
                endsAtLocal: terminal.endsAtLocal,
                providerCredentialId: terminal.providerCredentialId,
                occurredAt: terminal.occurredAt,
              },
            } as const;
          }),
          Match.when(
            "rejected",
            () =>
              ({
                kind: "rejected",
                failureCode:
                  terminal.failureCode ?? "standalone_provider_rejected",
              }) as const
          ),
          Match.when(
            "ambiguous",
            () =>
              ({
                kind: "ambiguous",
                failureCode:
                  terminal.failureCode ?? "standalone_provider_ambiguous",
              }) as const
          ),
          Match.when("started", () => ({ kind: "in-progress" }) as const),
          Match.when("reconciled", () => ({ kind: "in-progress" }) as const),
          Match.exhaustive
        );

      const appendOrResolveStaleAmbiguous = Effect.fn(function* (input: {
        readonly prior: StandaloneAccessCodeAttemptEventRow;
        readonly occurredAt: Temporal.Instant;
      }) {
        yield* insertTerminalEvent({
          attempt: input.prior,
          actor: {
            actor: input.prior.actor,
            actorAccountId: input.prior.actorAccountId,
            actorAccountEmail: input.prior.actorAccountEmail,
          },
          variance: input.prior.variance,
          eventKind: "ambiguous",
          occurredAt: input.occurredAt,
          providerCredentialId: null,
          providerStatusCode: null,
          failureCode: "standalone_attempt_stale",
        });
        const [terminal] = yield* findTerminalEvent(input.prior.attemptId);
        if (!terminal) {
          return yield* new StandaloneAccessCodeAttemptLogStorageError({
            operation: "claim",
            attemptId: input.prior.attemptId,
            message:
              "Conflicting standalone access-code terminal event could not be read.",
          });
        }
        return terminal;
      });

      const cleanupRequired = (prior: StandaloneAccessCodeAttemptEventRow) =>
        ({
          kind: "cleanup-required",
          cleanupTarget: {
            attemptId: prior.attemptId,
            name: prior.name,
          } satisfies AdministrationStandaloneAccessCodeCleanupTarget,
        }) as const;

      const resolveReplay = Effect.fn(function* (
        stored: StandaloneAccessCodeAttemptEventRow,
        input: {
          readonly attempt: StandaloneAccessCodeAttempt;
          readonly claimedAt: Temporal.Instant;
          readonly staleBefore: Temporal.Instant;
          readonly providerCredentialRemovedAttemptId?: AdministrationStandaloneAccessCodeAttemptId;
        }
      ) {
        if (!matchesAttempt(stored, input.attempt)) {
          return { kind: "mismatch" } as const;
        }

        let terminal = (yield* findTerminalEvent(input.attempt.attemptId))[0];
        if (
          !terminal &&
          Temporal.Instant.compare(stored.occurredAt, input.staleBefore) <= 0
        ) {
          terminal = yield* appendOrResolveStaleAmbiguous({
            prior: stored,
            occurredAt: input.claimedAt,
          });
        }
        if (!terminal) return { kind: "in-progress" } as const;

        const resolution = resolveTerminalEvent(terminal);
        if (resolution.kind === "in-progress") return resolution;

        if (
          resolution.kind === "ambiguous" &&
          input.providerCredentialRemovedAttemptId === input.attempt.attemptId
        ) {
          yield* insertReconciledEvent({
            attempt: input.attempt,
            prior: terminal,
            occurredAt: input.claimedAt,
          });
          return { kind: "reconciled" } as const;
        }
        return resolution;
      });

      /**
       * Whether a removed attempt is ambiguous and so needs reconciling. A
       * stale started attempt first gets its ambiguous terminal event, unless
       * a concurrent writer recorded another outcome.
       */
      const settlesAsAmbiguous = Effect.fn(function* (
        target: {
          readonly prior: StandaloneAccessCodeAttemptEventRow;
          readonly staleStarted: boolean;
        },
        occurredAt: Temporal.Instant
      ) {
        if (!target.staleStarted) return true;
        const terminal = yield* appendOrResolveStaleAmbiguous({
          prior: target.prior,
          occurredAt,
        });
        return resolveTerminalEvent(terminal).kind === "ambiguous";
      });

      /**
       * The earlier attempts of the window whose code an administrator must
       * remove. A stale attempt without a recorded outcome isn't one: its
       * code may have been handed out and in use. Its own client replays it
       * when no answer arrived, which records it as ambiguous. Until then it
       * is owed only if the administrator already confirmed its removal.
       */
      const owedCleanups = Effect.fn(function* (input: ClaimInput) {
        const [owed, unrecorded] = Arr.partition(
          yield* unreconciledAmbiguousAttempts(input),
          ({ prior, staleStarted }) =>
            staleStarted &&
            prior.attemptId !== input.providerCredentialRemovedAttemptId
              ? Result.fail(prior.attemptId)
              : Result.succeed({ prior, staleStarted })
        );
        if (unrecorded.length > 0) {
          yield* Effect.logWarning(
            "Standalone access-code attempts have no recorded outcome",
            { attemptIds: unrecorded }
          );
        }
        return owed;
      });

      /**
       * Reconciles the oldest unreconciled ambiguous attempt in the device
       * window once its provider credential was removed. Returns the cleanup
       * an administrator still owes before a new attempt may claim.
       */
      const reconcileAmbiguousAttempt = Effect.fn(function* (
        input: ClaimInput
      ) {
        const [target] = yield* owedCleanups(input);
        if (!target) return undefined;
        if (
          input.providerCredentialRemovedAttemptId !== target.prior.attemptId
        ) {
          return cleanupRequired(target.prior);
        }

        if (yield* settlesAsAmbiguous(target, input.claimedAt)) {
          yield* insertReconciledEvent({
            attempt: input.attempt,
            prior: target.prior,
            occurredAt: input.claimedAt,
          });
        }

        const [next] = yield* owedCleanups(input);
        return next ? cleanupRequired(next.prior) : undefined;
      });

      /** Starts the attempt on the first provider variance still free. */
      const claimFreeVariance = Effect.fn(function* (input: ClaimInput) {
        const occupied = yield* occupiedVariances(input.attempt);
        const variance = standaloneAccessCodeProviderVariances.find(
          (candidate) => !occupied.includes(candidate)
        );
        if (variance === undefined) return { kind: "exhausted" } as const;

        const inserted = yield* insertStartedEvent({
          attempt: input.attempt,
          variance,
          claimedAt: input.claimedAt,
        });
        if (inserted.length > 0) {
          return { kind: "claimed", variance } as const;
        }

        const [raced] = yield* findStartedEvent(input.attempt.attemptId);
        if (!raced) {
          return yield* new StandaloneAccessCodeAttemptLogStorageError({
            operation: "claim",
            attemptId: input.attempt.attemptId,
            message:
              "Concurrent attempt claim could not be read after conflict.",
          });
        }
        return yield* resolveReplay(raced, input);
      });

      const claimAttempt = Effect.fn(function* (input: ClaimInput) {
        const [existing] = yield* findStartedEvent(input.attempt.attemptId);
        if (existing) return yield* resolveReplay(existing, input);

        const cleanup = yield* reconcileAmbiguousAttempt(input);
        if (cleanup) return cleanup;
        return yield* claimFreeVariance(input);
      });

      return StandaloneAccessCodeAttemptLogRepository.of({
        claim: Effect.fn("StandaloneAccessCodeAttemptLogRepository.claim")(
          function* (input) {
            return yield* transaction(
              lockDeviceWindow(input.attempt).pipe(
                Effect.andThen(claimAttempt(input))
              )
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new StandaloneAccessCodeAttemptLogStorageError({
                    operation: "claim",
                    attemptId: input.attempt.attemptId,
                    message:
                      "Standalone access-code attempt could not be claimed.",
                    cause,
                  })
              )
            );
          }
        ),
        appendTerminal: Effect.fn(
          "StandaloneAccessCodeAttemptLogRepository.appendTerminal"
        )(function* (input) {
          return yield* transaction(
            lockDeviceWindow(input.attempt).pipe(
              Effect.andThen(
                Effect.gen(function* () {
                  const written = yield* insertTerminalEvent({
                    attempt: input.attempt,
                    actor: toAttemptEventActor(input.attempt.actor),
                    variance: input.variance,
                    eventKind: input.eventKind,
                    occurredAt: input.occurredAt,
                    providerCredentialId: input.providerCredentialId ?? null,
                    providerStatusCode: input.providerStatusCode ?? null,
                    failureCode: input.failureCode ?? null,
                  });
                  if (written.length > 0) {
                    return { kind: "appended" } as const;
                  }

                  const [existing] = yield* findTerminalEvent(
                    input.attempt.attemptId
                  );
                  if (!existing) {
                    return yield* new StandaloneAccessCodeAttemptLogStorageError(
                      {
                        operation: "append_terminal",
                        attemptId: input.attempt.attemptId,
                        message:
                          "Conflicting standalone access-code terminal event could not be read.",
                      }
                    );
                  }

                  const stored = resolveTerminalEvent(existing);
                  if (stored.kind === "in-progress") {
                    return yield* new StandaloneAccessCodeAttemptLogStorageError(
                      {
                        operation: "append_terminal",
                        attemptId: input.attempt.attemptId,
                        message:
                          "Conflicting standalone access-code terminal event did not resolve to a terminal outcome.",
                      }
                    );
                  }
                  return {
                    kind: "already-terminal",
                    terminal: stored,
                  } as const;
                })
              )
            )
          ).pipe(
            // A failed COMMIT is a defect; the caller must learn of it too.
            Effect.catchDefect((defect) => Effect.fail(defect)),
            Effect.mapError(
              (cause) =>
                new StandaloneAccessCodeAttemptLogStorageError({
                  operation: "append_terminal",
                  attemptId: input.attempt.attemptId,
                  message:
                    "Standalone access-code terminal event could not be written.",
                  cause,
                })
            )
          );
        }),
      });
    })
  );

  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
