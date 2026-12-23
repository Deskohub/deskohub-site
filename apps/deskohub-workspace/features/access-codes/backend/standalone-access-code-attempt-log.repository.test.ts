import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import assert from "node:assert/strict";
import {
  AlgoPinSchema,
  IgloohomeDeviceIdSchema,
  IgloohomePinIdSchema,
  IgloohomeService,
} from "@deskohub/igloohome";
import {
  AdministrationProviderCredentialId,
  AdministrationStandaloneAccessCodeAttemptId,
  AdministrationStandaloneAccessCodeName,
  AdministrationWorkspaceSiteLocalWholeHourDateTime,
} from "@deskohub/workspace-admin-api";
import { eq, inArray, sql } from "drizzle-orm";
import { Cause, Effect, Exit, Fiber, Layer, Schema } from "effect";
import { Pool } from "pg";
import { standaloneAccessCodeAttemptEvents } from "@/db/schema";
import type { AdministratorAccountActor } from "@/features/administrators/account-role";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  holdPostgresTransaction,
  waitForAdvisoryLockWaiter,
  waitForPostgresLockWaiter,
} from "@/shared/testing/workspace-postgres-lock-waiters.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { StandaloneAccessCodeAdministration } from "./standalone-access-code-administration.service";
import {
  type IStandaloneAccessCodeAttemptLogRepository,
  type StandaloneAccessCodeAttempt,
  StandaloneAccessCodeAttemptLogRepository,
  StandaloneAccessCodeAttemptLogStorageError,
} from "./standalone-access-code-attempt-log.repository";

const decodeAttemptId = Schema.decodeUnknownSync(
  AdministrationStandaloneAccessCodeAttemptId
);
const attemptIds = [
  decodeAttemptId("01980000-0000-7000-8000-000000000101"),
  decodeAttemptId("01980000-0000-7000-8000-000000000102"),
  decodeAttemptId("01980000-0000-7000-8000-000000000103"),
  decodeAttemptId("01980000-0000-7000-8000-000000000104"),
  decodeAttemptId("01980000-0000-7000-8000-000000000105"),
  decodeAttemptId("01980000-0000-7000-8000-000000000106"),
  decodeAttemptId("01980000-0000-7000-8000-000000000107"),
  decodeAttemptId("01980000-0000-7000-8000-000000000108"),
];
let nextAttemptIdIndex = 0;

let actor: AdministratorAccountActor;
let otherAccountActor: AdministratorAccountActor;
const source = "dhw-cli";
const deviceId = Schema.decodeUnknownSync(IgloohomeDeviceIdSchema)(
  "fixture-ek1"
);
const providerCredentialId = Schema.decodeUnknownSync(
  AdministrationProviderCredentialId
)("fixture-pin-id");
const pin = Schema.decodeUnknownSync(AlgoPinSchema)("7654321");
const accessName = AdministrationStandaloneAccessCodeName.make("Booth A");
const siteLocal = (value: "2026-09-10T10:00" | "2026-09-10T12:00") =>
  AdministrationWorkspaceSiteLocalWholeHourDateTime.make(value);

const window = {
  startsAtLocal: siteLocal("2026-09-10T10:00"),
  endsAtLocal: siteLocal("2026-09-10T12:00"),
  startsAt: Temporal.Instant.from("2026-09-10T08:00:00Z"),
  endsAt: Temporal.Instant.from("2026-09-10T10:00:00Z"),
};

const newAttemptId = () => {
  const attemptId = attemptIds[nextAttemptIdIndex++];
  assert(attemptId, "Expected an unused attempt id fixture");
  return attemptId;
};

const attemptFixture = (
  overrides?: Partial<StandaloneAccessCodeAttempt>
): StandaloneAccessCodeAttempt => ({
  attemptId: newAttemptId(),
  actor,
  source,
  name: accessName,
  deviceId,
  startsAtLocal: window.startsAtLocal,
  endsAtLocal: window.endsAtLocal,
  startsAt: window.startsAt,
  endsAt: window.endsAt,
  ...overrides,
});

const postgresDatabase = await connectWorkspacePostgresTestDatabase();

describe.skipIf(!postgresDatabase)(
  "StandaloneAccessCodeAttemptLogRepository on Postgres",
  () => {
    if (!postgresDatabase) return;
    let attempts: IStandaloneAccessCodeAttemptLogRepository;
    const testAccounts: AdministratorAccountActor[] = [];

    const claim = (input: {
      readonly attempt: StandaloneAccessCodeAttempt;
      readonly claimedAt?: Temporal.Instant;
      readonly staleBefore?: Temporal.Instant;
      readonly providerCredentialRemovedAttemptId?: AdministrationStandaloneAccessCodeAttemptId;
    }) => {
      const claimedAt = input.claimedAt ?? Temporal.Now.instant();
      return attempts.claim({
        attempt: input.attempt,
        claimedAt,
        staleBefore:
          input.staleBefore ??
          claimedAt.subtract({
            milliseconds: 60_000,
          }),
        providerCredentialRemovedAttemptId:
          input.providerCredentialRemovedAttemptId,
      });
    };

    beforeAll(async () => {
      actor = await Effect.runPromise(
        workspaceFixtures(postgresDatabase.db).account(
          "standalone-access-code-attempt",
          { roles: ["administrator"] }
        )
      );
      testAccounts.push(actor);
      otherAccountActor = await Effect.runPromise(
        workspaceFixtures(postgresDatabase.db).account(
          "standalone-access-code-other-actor"
        )
      );
      testAccounts.push(otherAccountActor);
      attempts = await Effect.runPromise(
        Effect.gen(function* () {
          return yield* StandaloneAccessCodeAttemptLogRepository;
        }).pipe(
          Effect.provide(
            StandaloneAccessCodeAttemptLogRepository.Default.pipe(
              Layer.provide(postgresDatabase.layer)
            )
          )
        )
      );
    });

    afterEach(async () => {
      await Effect.runPromise(
        postgresDatabase.db
          .delete(standaloneAccessCodeAttemptEvents)
          .where(
            inArray(standaloneAccessCodeAttemptEvents.attemptId, attemptIds)
          )
      );
      nextAttemptIdIndex = 0;
    });

    const eventKindsOf = async (attemptId: (typeof attemptIds)[number]) => {
      const rows = await Effect.runPromise(
        postgresDatabase.db
          .select({ eventKind: standaloneAccessCodeAttemptEvents.eventKind })
          .from(standaloneAccessCodeAttemptEvents)
          .where(eq(standaloneAccessCodeAttemptEvents.attemptId, attemptId))
      );
      return rows.map(({ eventKind }) => eventKind).sort();
    };

    const loadEvents = async (attemptId: (typeof attemptIds)[number]) =>
      Effect.runPromise(
        postgresDatabase.db
          .select()
          .from(standaloneAccessCodeAttemptEvents)
          .where(eq(standaloneAccessCodeAttemptEvents.attemptId, attemptId))
      );

    const barrierPool = new Pool({
      connectionString: process.env.WORKSPACE_TEST_DATABASE_URL,
    });
    afterAll(async () => {
      await barrierPool.end();
      await Effect.runPromise(
        workspaceFixtures(postgresDatabase.db).deleteAccounts(testAccounts)
      );
    });

    const reconcileBarrierKey = 987654321099;

    const installReconcileBarrier = async () => {
      await barrierPool.query(`
        create or replace function standalone_access_code_attempt_events_test_reconcile_barrier()
        returns trigger as $$
        begin
          if new.event_kind in ('ambiguous', 'reconciled') then
            perform pg_advisory_xact_lock(${reconcileBarrierKey}::bigint);
          end if;
          return new;
        end;
        $$ language plpgsql
      `);
      await barrierPool.query(`
        drop trigger if exists standalone_access_code_attempt_events_reconcile_barrier
        on standalone_access_code_attempt_events
      `);
      await barrierPool.query(`
        create trigger standalone_access_code_attempt_events_reconcile_barrier
        before insert on standalone_access_code_attempt_events
        for each row execute function
          standalone_access_code_attempt_events_test_reconcile_barrier()
      `);
    };

    const removeReconcileBarrier = async () => {
      await barrierPool.query(`
        drop trigger if exists standalone_access_code_attempt_events_reconcile_barrier
        on standalone_access_code_attempt_events
      `);
      await barrierPool.query(`
        drop function if exists
          standalone_access_code_attempt_events_test_reconcile_barrier()
      `);
    };

    /** Drops the first `failures` commits that store a created event. */
    const installFailingCreatedCommit = async (failures: number) => {
      await removeFailingCreatedCommit();
      // A sequence keeps counting across the transactions it rolls back.
      await barrierPool.query(
        "create sequence standalone_access_code_test_created_commits"
      );
      await barrierPool.query(`
        create function standalone_access_code_test_fail_created_commit()
        returns trigger as $$
        begin
          if nextval('standalone_access_code_test_created_commits') <= ${failures} then
            raise exception 'fixture commit failure';
          end if;
          return null;
        end;
        $$ language plpgsql
      `);
      await barrierPool.query(`
        create constraint trigger standalone_access_code_test_created_commit
        after insert on standalone_access_code_attempt_events
        deferrable initially deferred
        for each row when (new.event_kind = 'created')
        execute function standalone_access_code_test_fail_created_commit()
      `);
    };

    const removeFailingCreatedCommit = async () => {
      await barrierPool.query(`
        drop trigger if exists standalone_access_code_test_created_commit
        on standalone_access_code_attempt_events
      `);
      await barrierPool.query(
        "drop function if exists standalone_access_code_test_fail_created_commit()"
      );
      await barrierPool.query(
        "drop sequence if exists standalone_access_code_test_created_commits"
      );
    };

    const createCode = (
      attempt: StandaloneAccessCodeAttempt,
      whileIssuing: () => Promise<void> = async () => {}
    ) =>
      Effect.gen(function* () {
        const administration = yield* StandaloneAccessCodeAdministration;
        return yield* administration.create({
          attemptId: attempt.attemptId,
          actor: attempt.actor,
          source: attempt.source,
          request: {
            name: attempt.name,
            startsAt: attempt.startsAtLocal,
            endsAt: attempt.endsAtLocal,
          },
        });
      }).pipe(
        Effect.provide(
          StandaloneAccessCodeAdministration.Default.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(
                  StandaloneAccessCodeAttemptLogRepository,
                  attempts
                ),
                Layer.mock(IgloohomeService, {
                  issueHourlyAlgoPin: () =>
                    Effect.promise(whileIssuing).pipe(
                      Effect.as({
                        pin,
                        pinId: IgloohomePinIdSchema.make("fixture-pin-id"),
                      })
                    ),
                })
              )
            )
          )
        )
      );

    const windowLockKey = [
      "standalone-access-code",
      `${deviceId}|${window.startsAt.toString()}|${window.endsAt.toString()}`,
    ] as const;

    /** Holds the window's lock, so saving an outcome waits for `commit`. */
    const holdWindowLock = () =>
      holdPostgresTransaction(
        barrierPool,
        "select pg_advisory_xact_lock(hashtext($1), hashtext($2))",
        windowLockKey
      );

    /** Waits for a save that runs on after its caller has its answer. */
    const waitForCreatedEvent = async (
      attemptId: (typeof attemptIds)[number]
    ) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if ((await eventKindsOf(attemptId)).includes("created")) return;
        await Bun.sleep(10);
      }
      throw new Error("Timed out waiting for the created event.");
    };

    const insertRogueCreatedEvent = {
      text: `insert into standalone_access_code_attempt_events
        (attempt_id, event_kind, actor_account_id, actor_account_email, source,
         name, device_id, starts_at_local, ends_at_local, starts_at, ends_at,
         variance, provider_credential_id, occurred_at)
       values ($1, 'created', $2, $3, $4, $5, $6, $7, $8, $9, $10, 2, $11, $12)`,
      values: (attemptId: string, occurredAt: Temporal.Instant) => [
        attemptId,
        actor.accountId,
        actor.email,
        source,
        accessName,
        deviceId,
        window.startsAtLocal,
        window.endsAtLocal,
        window.startsAt.toString(),
        window.endsAt.toString(),
        providerCredentialId,
        occurredAt.toString(),
      ],
    };

    test("allocates standalone variances 2 and 3, then rejects a third attempt", async () => {
      const firstAttempt = attemptFixture();
      const secondAttempt = attemptFixture();
      const thirdAttempt = attemptFixture();

      const first = await Effect.runPromise(claim({ attempt: firstAttempt }));
      const second = await Effect.runPromise(claim({ attempt: secondAttempt }));
      const third = await Effect.runPromise(claim({ attempt: thirdAttempt }));

      expect(first).toMatchObject({ kind: "claimed", variance: 2 });
      expect(second).toMatchObject({ kind: "claimed", variance: 3 });
      expect(third).toMatchObject({ kind: "exhausted" });
      expect(await eventKindsOf(thirdAttempt.attemptId)).toEqual([]);
    });

    test("records the administrator account on started and terminal events", async () => {
      const attempt = attemptFixture();
      await Effect.runPromise(claim({ attempt }));
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt,
          variance: 2,
          eventKind: "created",
          occurredAt: Temporal.Now.instant(),
          providerCredentialId,
        })
      );

      const events = await loadEvents(attempt.attemptId);
      expect(events).toHaveLength(2);
      expect(events.map(({ eventKind }) => eventKind).sort()).toEqual([
        "created",
        "started",
      ]);
      for (const event of events) {
        expect(event.actor).toBeNull();
        expect(event.actorAccountId).toBe(actor.accountId);
        expect(event.actorAccountEmail).toBe(actor.email);
      }
    });

    test("reuses a variance once its attempt is definitively rejected", async () => {
      const first = attemptFixture();
      const second = attemptFixture();
      await Effect.runPromise(claim({ attempt: first }));
      await Effect.runPromise(claim({ attempt: second }));

      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: first,
          variance: 2,
          eventKind: "rejected",
          occurredAt: Temporal.Now.instant(),
          failureCode: "standalone_provider_rejected",
          providerStatusCode: 422,
        })
      );

      const reused = await Effect.runPromise(
        claim({ attempt: attemptFixture() })
      );
      expect(reused).toMatchObject({ kind: "claimed", variance: 2 });
    });

    test("keeps created and ambiguous attempts occupying their variance", async () => {
      const created = attemptFixture();
      const ambiguous = attemptFixture();
      await Effect.runPromise(claim({ attempt: created }));
      await Effect.runPromise(claim({ attempt: ambiguous }));
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: created,
          variance: 2,
          eventKind: "created",
          occurredAt: Temporal.Now.instant(),
          providerCredentialId,
        })
      );
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: ambiguous,
          variance: 3,
          eventKind: "ambiguous",
          occurredAt: Temporal.Now.instant(),
          failureCode: "standalone_provider_ambiguous",
        })
      );

      const unconfirmed = await Effect.runPromise(
        claim({ attempt: attemptFixture() })
      );
      expect(unconfirmed).toMatchObject({ kind: "cleanup-required" });

      const confirmed = await Effect.runPromise(
        claim({
          attempt: attemptFixture(),
          providerCredentialRemovedAttemptId: ambiguous.attemptId,
        })
      );
      expect(confirmed).toMatchObject({ kind: "claimed", variance: 3 });

      const next = await Effect.runPromise(
        claim({ attempt: attemptFixture() })
      );
      expect(next).toMatchObject({ kind: "exhausted" });
    });

    test("replays an in-flight attempt and rejects a replay with different input", async () => {
      const attempt = attemptFixture();
      const first = await Effect.runPromise(claim({ attempt }));
      const replay = await Effect.runPromise(claim({ attempt }));
      const mismatch = await Effect.runPromise(
        claim({
          attempt: {
            ...attempt,
            name: AdministrationStandaloneAccessCodeName.make("Renamed Booth"),
          },
        })
      );

      expect(first).toMatchObject({ kind: "claimed", variance: 2 });
      expect(replay).toMatchObject({ kind: "in-progress" });
      expect(mismatch).toMatchObject({ kind: "mismatch" });
      expect(await eventKindsOf(attempt.attemptId)).toEqual(["started"]);
    });

    test("rejects a replay that changes actor or source", async () => {
      const attempt = attemptFixture();
      await Effect.runPromise(claim({ attempt }));

      const otherActor = await Effect.runPromise(
        claim({
          attempt: {
            ...attempt,
            actor: otherAccountActor,
          },
        })
      );
      const otherSource = await Effect.runPromise(
        claim({
          attempt: { ...attempt, source: "admin-ui" },
        })
      );

      expect(otherActor).toMatchObject({ kind: "mismatch" });
      expect(otherSource).toMatchObject({ kind: "mismatch" });
    });

    test("resolves a stale started event conservatively to ambiguous", async () => {
      const attempt = attemptFixture();
      await Effect.runPromise(claim({ attempt }));

      const staleReplay = await Effect.runPromise(
        claim({ attempt, staleBefore: Temporal.Now.instant() })
      );
      expect(staleReplay).toMatchObject({
        kind: "ambiguous",
        failureCode: "standalone_attempt_stale",
      });
      expect(await eventKindsOf(attempt.attemptId)).toEqual([
        "ambiguous",
        "started",
      ]);
      const events = await loadEvents(attempt.attemptId);
      const startedEvent = events.find(
        ({ eventKind }) => eventKind === "started"
      );
      const ambiguousEvent = events.find(
        ({ eventKind }) => eventKind === "ambiguous"
      );
      expect(startedEvent).toMatchObject({
        actor: null,
        actorAccountId: actor.accountId,
        actorAccountEmail: actor.email,
      });
      expect(ambiguousEvent?.actor).toBeNull();
      expect(ambiguousEvent?.actorAccountId).toBe(startedEvent?.actorAccountId);
      expect(ambiguousEvent?.actorAccountEmail).toBe(
        startedEvent?.actorAccountEmail
      );

      const laterReplay = await Effect.runPromise(claim({ attempt }));
      expect(laterReplay).toMatchObject({
        kind: "ambiguous",
        failureCode: "standalone_attempt_stale",
      });
    });

    test("replays a created attempt with its provider credential", async () => {
      const attempt = attemptFixture();
      await Effect.runPromise(claim({ attempt }));
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt,
          variance: 2,
          eventKind: "created",
          occurredAt: Temporal.Instant.from("2026-09-10T08:00:00Z"),
          providerCredentialId,
        })
      );

      const replay = await Effect.runPromise(claim({ attempt }));
      expect(replay).toMatchObject({
        kind: "created",
        terminal: {
          providerCredentialId,
          name: accessName,
          startsAtLocal: window.startsAtLocal,
          endsAtLocal: window.endsAtLocal,
          occurredAt: Temporal.Instant.from("2026-09-10T08:00:00Z"),
        },
      });
    });

    test("returns the stored created resolution when a later terminal append conflicts", async () => {
      const attempt = attemptFixture();
      const occurredAt = Temporal.Instant.from("2026-09-10T08:00:00Z");
      await Effect.runPromise(claim({ attempt }));
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt,
          variance: 2,
          eventKind: "created",
          occurredAt,
          providerCredentialId,
        })
      );

      const conflicting = await Effect.runPromise(
        attempts.appendTerminal({
          attempt,
          variance: 2,
          eventKind: "rejected",
          occurredAt: Temporal.Now.instant(),
          failureCode: "standalone_provider_rejected",
        })
      );

      expect(conflicting).toEqual({
        kind: "already-terminal",
        terminal: {
          kind: "created",
          terminal: {
            name: accessName,
            startsAtLocal: window.startsAtLocal,
            endsAtLocal: window.endsAtLocal,
            providerCredentialId,
            occurredAt,
          },
        },
      });
      expect(await eventKindsOf(attempt.attemptId)).toEqual([
        "created",
        "started",
      ]);
    });

    test("returns the stored stale-ambiguous resolution when a late created append conflicts", async () => {
      const attempt = attemptFixture();
      await Effect.runPromise(claim({ attempt }));
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt,
          variance: 2,
          eventKind: "ambiguous",
          occurredAt: Temporal.Now.instant(),
          failureCode: "standalone_attempt_stale",
        })
      );

      const lateCreated = await Effect.runPromise(
        attempts.appendTerminal({
          attempt,
          variance: 2,
          eventKind: "created",
          occurredAt: Temporal.Now.instant(),
          providerCredentialId,
        })
      );

      expect(lateCreated).toEqual({
        kind: "already-terminal",
        terminal: {
          kind: "ambiguous",
          failureCode: "standalone_attempt_stale",
        },
      });
      expect(await eventKindsOf(attempt.attemptId)).toEqual([
        "ambiguous",
        "started",
      ]);
    });

    test("serializes concurrent claims into distinct variances", async () => {
      const results = await Promise.all([
        Effect.runPromise(claim({ attempt: attemptFixture() })),
        Effect.runPromise(claim({ attempt: attemptFixture() })),
        Effect.runPromise(claim({ attempt: attemptFixture() })),
      ]);
      const variances = results
        .filter((result) => result.kind === "claimed")
        .map((result) => (result.kind === "claimed" ? result.variance : null));

      expect(variances.sort()).toEqual([2, 3]);
      expect(
        results.filter((result) => result.kind === "exhausted")
      ).toHaveLength(1);
    });

    test("blocks an unconfirmed new attempt while an ambiguous attempt occupies the window", async () => {
      const ambiguous = attemptFixture();
      await Effect.runPromise(claim({ attempt: ambiguous }));
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: ambiguous,
          variance: 2,
          eventKind: "ambiguous",
          occurredAt: Temporal.Now.instant(),
          failureCode: "standalone_provider_ambiguous",
        })
      );

      const blockedAttempt = attemptFixture();
      const blocked = await Effect.runPromise(
        claim({ attempt: blockedAttempt })
      );

      expect(blocked).toMatchObject({ kind: "cleanup-required" });
      expect(await eventKindsOf(blockedAttempt.attemptId)).toEqual([]);
    });

    test("does not ask for the removal of an attempt whose outcome was never recorded", async () => {
      const unrecorded = attemptFixture();
      await Effect.runPromise(claim({ attempt: unrecorded }));

      const next = await Effect.runPromise(
        claim({
          attempt: attemptFixture(),
          staleBefore: Temporal.Now.instant(),
        })
      );

      // The unrecorded code may be in use, so it keeps its variance.
      expect(next).toMatchObject({ kind: "claimed", variance: 3 });
      expect(await eventKindsOf(unrecorded.attemptId)).toEqual(["started"]);
    });

    test("asks for the removal of an unrecorded attempt once its own client reports no answer", async () => {
      const unanswered = attemptFixture();
      await Effect.runPromise(claim({ attempt: unanswered }));
      const replay = await Effect.runPromise(
        claim({ attempt: unanswered, staleBefore: Temporal.Now.instant() })
      );
      expect(replay).toMatchObject({ kind: "ambiguous" });

      const blockedAttempt = attemptFixture();
      const blocked = await Effect.runPromise(
        claim({ attempt: blockedAttempt })
      );
      expect(blocked).toEqual({
        kind: "cleanup-required",
        cleanupTarget: { attemptId: unanswered.attemptId, name: accessName },
      });
      expect(await eventKindsOf(blockedAttempt.attemptId)).toEqual([]);
    });

    test("fails a terminal append whose commit fails with a storage error", async () => {
      const attempt = attemptFixture();
      await Effect.runPromise(claim({ attempt }));
      await installFailingCreatedCommit(1);
      try {
        const exit = await Effect.runPromiseExit(
          attempts.appendTerminal({
            attempt,
            variance: 2,
            eventKind: "created",
            occurredAt: Temporal.Now.instant(),
            providerCredentialId,
          })
        );
        assert(Exit.isFailure(exit));
        expect(Cause.squash(exit.cause)).toBeInstanceOf(
          StandaloneAccessCodeAttemptLogStorageError
        );
        expect(Cause.hasDies(exit.cause)).toBe(false);
      } finally {
        await removeFailingCreatedCommit();
      }
    });

    test("records a created code whose first save fails, so the next request is not asked to remove it", async () => {
      const attempt = attemptFixture();
      await installFailingCreatedCommit(1);
      try {
        const outcome = await Effect.runPromise(createCode(attempt));
        expect(outcome).toMatchObject({ outcome: "created", pin });
      } finally {
        await removeFailingCreatedCommit();
      }
      expect(await eventKindsOf(attempt.attemptId)).toEqual([
        "created",
        "started",
      ]);

      const next = await Effect.runPromise(
        claim({
          attempt: attemptFixture(),
          staleBefore: Temporal.Now.instant(),
        })
      );
      expect(next).toMatchObject({ kind: "claimed", variance: 3 });
    });

    test("returns the PIN while a slow save is pending, and stores the event afterwards", async () => {
      const attempt = attemptFixture();
      let held: Awaited<ReturnType<typeof holdWindowLock>> | undefined;
      try {
        const outcome = await Effect.runPromise(
          createCode(attempt, async () => {
            held = await holdWindowLock();
          })
        );
        expect(outcome).toMatchObject({ outcome: "created", pin });
        expect(await eventKindsOf(attempt.attemptId)).toEqual(["started"]);
      } finally {
        await held?.commit();
      }
      await waitForCreatedEvent(attempt.attemptId);
    });

    test("stores the created event when the caller leaves during the save", async () => {
      const attempt = attemptFixture();
      let held: Awaited<ReturnType<typeof holdWindowLock>> | undefined;
      try {
        const creation = Effect.runFork(
          createCode(attempt, async () => {
            held = await holdWindowLock();
          })
        );
        await waitForAdvisoryLockWaiter(barrierPool, windowLockKey);
        await Effect.runPromise(Fiber.interrupt(creation));
        expect(await eventKindsOf(attempt.attemptId)).toEqual(["started"]);
      } finally {
        await held?.commit();
      }
      await waitForCreatedEvent(attempt.attemptId);
    });

    test("does not treat an old created attempt as unresolved ambiguity", async () => {
      const created = attemptFixture();
      const staleClaimedAt = Temporal.Now.instant().subtract({ minutes: 5 });
      await Effect.runPromise(
        claim({ attempt: created, claimedAt: staleClaimedAt })
      );
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: created,
          variance: 2,
          eventKind: "created",
          occurredAt: staleClaimedAt,
          providerCredentialId,
        })
      );

      const next = attemptFixture();
      const unconfirmed = await Effect.runPromise(claim({ attempt: next }));
      expect(unconfirmed).toMatchObject({ kind: "claimed", variance: 3 });

      const reconciledRows = (await loadEvents(created.attemptId)).filter(
        ({ eventKind }) => eventKind === "reconciled"
      );
      expect(reconciledRows).toHaveLength(0);
    });

    test("never reconciles a created attempt even with explicit confirmation", async () => {
      const created = attemptFixture();
      const staleClaimedAt = Temporal.Now.instant().subtract({ minutes: 5 });
      await Effect.runPromise(
        claim({ attempt: created, claimedAt: staleClaimedAt })
      );
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: created,
          variance: 2,
          eventKind: "created",
          occurredAt: staleClaimedAt,
          providerCredentialId,
        })
      );

      const confirmed = await Effect.runPromise(
        claim({
          attempt: attemptFixture(),
          providerCredentialRemovedAttemptId: created.attemptId,
        })
      );
      expect(confirmed).toMatchObject({ kind: "claimed", variance: 3 });

      const reconciledRows = (await loadEvents(created.attemptId)).filter(
        ({ eventKind }) => eventKind === "reconciled"
      );
      expect(reconciledRows).toHaveLength(0);
    });

    test("does not treat an old rejected attempt as unresolved ambiguity", async () => {
      const rejected = attemptFixture();
      const staleClaimedAt = Temporal.Now.instant().subtract({ minutes: 5 });
      await Effect.runPromise(
        claim({ attempt: rejected, claimedAt: staleClaimedAt })
      );
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: rejected,
          variance: 2,
          eventKind: "rejected",
          occurredAt: staleClaimedAt,
          failureCode: "standalone_provider_rejected",
          providerStatusCode: 422,
        })
      );

      const next = attemptFixture();
      const unconfirmed = await Effect.runPromise(claim({ attempt: next }));
      expect(unconfirmed).toMatchObject({ kind: "claimed", variance: 2 });

      const reconciledRows = (await loadEvents(rejected.attemptId)).filter(
        ({ eventKind }) => eventKind === "reconciled"
      );
      expect(reconciledRows).toHaveLength(0);
    });

    test("returns the stored prior name and attempt id as the cleanup target", async () => {
      const ambiguous = attemptFixture({
        name: AdministrationStandaloneAccessCodeName.make("Old Booth"),
      });
      await Effect.runPromise(claim({ attempt: ambiguous }));
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: ambiguous,
          variance: 2,
          eventKind: "ambiguous",
          occurredAt: Temporal.Now.instant(),
          failureCode: "standalone_provider_ambiguous",
        })
      );

      const blocked = await Effect.runPromise(
        claim({ attempt: attemptFixture() })
      );

      expect(blocked).toEqual({
        kind: "cleanup-required",
        cleanupTarget: {
          attemptId: ambiguous.attemptId,
          name: "Old Booth",
        },
      });
    });

    test("reconciles only the exact confirmed target and reports the next cleanup target", async () => {
      const first = attemptFixture({
        name: AdministrationStandaloneAccessCodeName.make("First Booth"),
      });
      const second = attemptFixture({
        name: AdministrationStandaloneAccessCodeName.make("Second Booth"),
      });
      const firstClaimedAt = Temporal.Now.instant().subtract({ seconds: 10 });
      const secondClaimedAt = firstClaimedAt.add({ seconds: 5 });
      await Effect.runPromise(
        claim({ attempt: first, claimedAt: firstClaimedAt })
      );
      await Effect.runPromise(
        claim({ attempt: second, claimedAt: secondClaimedAt })
      );
      for (const [attempt, claimedAt] of [
        [first, firstClaimedAt],
        [second, secondClaimedAt],
      ] as const) {
        await Effect.runPromise(
          attempts.appendTerminal({
            attempt,
            variance: attempt === first ? 2 : 3,
            eventKind: "ambiguous",
            occurredAt: claimedAt,
            failureCode: "standalone_provider_ambiguous",
          })
        );
      }

      const firstConfirmation = await Effect.runPromise(
        claim({
          attempt: attemptFixture(),
          providerCredentialRemovedAttemptId: first.attemptId,
        })
      );
      expect(firstConfirmation).toEqual({
        kind: "cleanup-required",
        cleanupTarget: {
          attemptId: second.attemptId,
          name: "Second Booth",
        },
      });
      expect(await eventKindsOf(first.attemptId)).toEqual([
        "ambiguous",
        "reconciled",
        "started",
      ]);
      expect(await eventKindsOf(second.attemptId)).toEqual([
        "ambiguous",
        "started",
      ]);

      const secondConfirmation = await Effect.runPromise(
        claim({
          attempt: attemptFixture(),
          providerCredentialRemovedAttemptId: second.attemptId,
        })
      );
      expect(secondConfirmation).toMatchObject({
        kind: "claimed",
        variance: 2,
      });
    });

    test("reconciles nothing when the confirmation names a different or already-reconciled target", async () => {
      const ambiguous = attemptFixture({
        name: AdministrationStandaloneAccessCodeName.make("Original Booth"),
      });
      const firstClaimedAt = Temporal.Now.instant().subtract({ seconds: 10 });
      await Effect.runPromise(
        claim({ attempt: ambiguous, claimedAt: firstClaimedAt })
      );
      const second = attemptFixture();
      const secondClaimedAt = firstClaimedAt.add({ seconds: 5 });
      await Effect.runPromise(
        claim({ attempt: second, claimedAt: secondClaimedAt })
      );
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: ambiguous,
          variance: 2,
          eventKind: "ambiguous",
          occurredAt: firstClaimedAt,
          failureCode: "standalone_provider_ambiguous",
        })
      );
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: second,
          variance: 3,
          eventKind: "ambiguous",
          occurredAt: secondClaimedAt,
          failureCode: "standalone_provider_ambiguous",
        })
      );

      const uninvolved = attemptFixture();
      const differentEcho = await Effect.runPromise(
        claim({
          attempt: attemptFixture(),
          providerCredentialRemovedAttemptId: uninvolved.attemptId,
        })
      );
      expect(differentEcho).toEqual({
        kind: "cleanup-required",
        cleanupTarget: {
          attemptId: ambiguous.attemptId,
          name: "Original Booth",
        },
      });
      expect(await eventKindsOf(ambiguous.attemptId)).toEqual([
        "ambiguous",
        "started",
      ]);

      const confirmed = await Effect.runPromise(
        claim({
          attempt: attemptFixture(),
          providerCredentialRemovedAttemptId: ambiguous.attemptId,
        })
      );
      expect(confirmed).toEqual({
        kind: "cleanup-required",
        cleanupTarget: {
          attemptId: second.attemptId,
          name: accessName,
        },
      });

      const staleEcho = await Effect.runPromise(
        claim({
          attempt: attemptFixture(),
          providerCredentialRemovedAttemptId: ambiguous.attemptId,
        })
      );
      expect(staleEcho).toEqual({
        kind: "cleanup-required",
        cleanupTarget: {
          attemptId: second.attemptId,
          name: accessName,
        },
      });
      const [ambiguousEvents, secondEvents] = await Promise.all([
        loadEvents(ambiguous.attemptId),
        loadEvents(second.attemptId),
      ]);
      expect(
        ambiguousEvents.filter(({ eventKind }) => eventKind === "reconciled")
      ).toHaveLength(1);
      expect(
        secondEvents.filter(({ eventKind }) => eventKind === "reconciled")
      ).toHaveLength(0);
    });

    test("does not silently reconcile an attempt that became ambiguous after the warning", async () => {
      const prior = attemptFixture({
        name: AdministrationStandaloneAccessCodeName.make("Prior Booth"),
      });
      const priorClaimedAt = Temporal.Now.instant().subtract({ seconds: 30 });
      await Effect.runPromise(
        claim({ attempt: prior, claimedAt: priorClaimedAt })
      );

      const latecomer = attemptFixture({
        name: AdministrationStandaloneAccessCodeName.make("Latecomer Booth"),
      });
      const latecomerClaimedAt = priorClaimedAt.add({ seconds: 5 });
      await Effect.runPromise(
        claim({ attempt: latecomer, claimedAt: latecomerClaimedAt })
      );

      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: prior,
          variance: 2,
          eventKind: "ambiguous",
          occurredAt: priorClaimedAt,
          failureCode: "standalone_provider_ambiguous",
        })
      );

      const warned = await Effect.runPromise(
        claim({ attempt: attemptFixture() })
      );
      expect(warned).toEqual({
        kind: "cleanup-required",
        cleanupTarget: {
          attemptId: prior.attemptId,
          name: "Prior Booth",
        },
      });

      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: latecomer,
          variance: 3,
          eventKind: "ambiguous",
          occurredAt: Temporal.Now.instant(),
          failureCode: "standalone_provider_ambiguous",
        })
      );

      const confirmed = await Effect.runPromise(
        claim({
          attempt: attemptFixture(),
          providerCredentialRemovedAttemptId: prior.attemptId,
        })
      );
      expect(confirmed).toEqual({
        kind: "cleanup-required",
        cleanupTarget: {
          attemptId: latecomer.attemptId,
          name: "Latecomer Booth",
        },
      });
      expect(await eventKindsOf(prior.attemptId)).toEqual([
        "ambiguous",
        "reconciled",
        "started",
      ]);
      expect(await eventKindsOf(latecomer.attemptId)).toEqual([
        "ambiguous",
        "started",
      ]);
    });

    test("requires an exact matching target id to reconcile an ambiguous replay", async () => {
      const ambiguous = attemptFixture();
      await Effect.runPromise(claim({ attempt: ambiguous }));
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: ambiguous,
          variance: 2,
          eventKind: "ambiguous",
          occurredAt: Temporal.Now.instant(),
          failureCode: "standalone_provider_ambiguous",
        })
      );

      const unconfirmedReplay = await Effect.runPromise(
        claim({ attempt: ambiguous })
      );
      expect(unconfirmedReplay).toMatchObject({
        kind: "ambiguous",
        failureCode: "standalone_provider_ambiguous",
      });

      const otherEcho = attemptFixture();
      const mismatchedReplay = await Effect.runPromise(
        claim({
          attempt: ambiguous,
          providerCredentialRemovedAttemptId: otherEcho.attemptId,
        })
      );
      expect(mismatchedReplay).toMatchObject({
        kind: "ambiguous",
        failureCode: "standalone_provider_ambiguous",
      });
      expect(await eventKindsOf(ambiguous.attemptId)).toEqual([
        "ambiguous",
        "started",
      ]);

      const confirmedReplay = await Effect.runPromise(
        claim({
          attempt: ambiguous,
          providerCredentialRemovedAttemptId: ambiguous.attemptId,
        })
      );
      expect(confirmedReplay).toMatchObject({ kind: "reconciled" });
      expect(await eventKindsOf(ambiguous.attemptId)).toEqual([
        "ambiguous",
        "reconciled",
        "started",
      ]);
    });

    test("frees only the confirmed ambiguous variance after explicit reconciliation", async () => {
      const ambiguous = attemptFixture();
      const created = attemptFixture();
      await Effect.runPromise(claim({ attempt: ambiguous }));
      await Effect.runPromise(claim({ attempt: created }));
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: ambiguous,
          variance: 2,
          eventKind: "ambiguous",
          occurredAt: Temporal.Now.instant(),
          failureCode: "standalone_provider_ambiguous",
        })
      );
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: created,
          variance: 3,
          eventKind: "created",
          occurredAt: Temporal.Now.instant(),
          providerCredentialId,
        })
      );

      const confirmed = await Effect.runPromise(
        claim({
          attempt: attemptFixture(),
          providerCredentialRemovedAttemptId: ambiguous.attemptId,
        })
      );

      expect(confirmed).toMatchObject({ kind: "claimed", variance: 2 });
      expect(await eventKindsOf(ambiguous.attemptId)).toEqual([
        "ambiguous",
        "reconciled",
        "started",
      ]);
      const reconciled = (await loadEvents(ambiguous.attemptId)).find(
        ({ eventKind }) => eventKind === "reconciled"
      );
      expect(reconciled?.actor).toBeNull();
      expect(reconciled?.actorAccountId).toBe(actor.accountId);
      expect(reconciled?.actorAccountEmail).toBe(actor.email);
      expect(reconciled?.failureCode).toBeNull();
      expect(reconciled?.providerCredentialId).toBeNull();
    });

    test("reconciles a stale started attempt and still replays it as ambiguous", async () => {
      const stale = attemptFixture();
      await Effect.runPromise(claim({ attempt: stale }));

      const confirmed = await Effect.runPromise(
        claim({
          attempt: attemptFixture(),
          providerCredentialRemovedAttemptId: stale.attemptId,
          staleBefore: Temporal.Now.instant(),
        })
      );
      expect(confirmed).toMatchObject({ kind: "claimed", variance: 2 });

      const staleReplay = await Effect.runPromise(
        claim({ attempt: stale, staleBefore: Temporal.Now.instant() })
      );
      expect(staleReplay).toMatchObject({
        kind: "ambiguous",
        failureCode: "standalone_attempt_stale",
      });
    });

    test("reports a reconciled replay without re-executing the attempt", async () => {
      const ambiguous = attemptFixture();
      await Effect.runPromise(claim({ attempt: ambiguous }));
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: ambiguous,
          variance: 2,
          eventKind: "ambiguous",
          occurredAt: Temporal.Now.instant(),
          failureCode: "standalone_provider_ambiguous",
        })
      );

      const reconciledReplay = await Effect.runPromise(
        claim({
          attempt: ambiguous,
          providerCredentialRemovedAttemptId: ambiguous.attemptId,
        })
      );
      expect(reconciledReplay).toMatchObject({ kind: "reconciled" });
      expect(await eventKindsOf(ambiguous.attemptId)).toEqual([
        "ambiguous",
        "reconciled",
        "started",
      ]);

      const unconfirmedReplay = await Effect.runPromise(
        claim({ attempt: ambiguous })
      );
      expect(unconfirmedReplay).toMatchObject({ kind: "ambiguous" });
    });

    test("reconciles exactly once under concurrent confirmed claims", async () => {
      const ambiguous = attemptFixture();
      await Effect.runPromise(claim({ attempt: ambiguous }));
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt: ambiguous,
          variance: 2,
          eventKind: "ambiguous",
          occurredAt: Temporal.Now.instant(),
          failureCode: "standalone_provider_ambiguous",
        })
      );

      const results = await Promise.all([
        Effect.runPromise(
          claim({
            attempt: attemptFixture(),
            providerCredentialRemovedAttemptId: ambiguous.attemptId,
          })
        ),
        Effect.runPromise(
          claim({
            attempt: attemptFixture(),
            providerCredentialRemovedAttemptId: ambiguous.attemptId,
          })
        ),
      ]);

      expect(results.map(({ kind }) => kind).sort()).toEqual([
        "claimed",
        "claimed",
      ]);
      const reconciledRows = (await loadEvents(ambiguous.attemptId)).filter(
        ({ eventKind }) => eventKind === "reconciled"
      );
      expect(reconciledRows).toHaveLength(1);
    });

    test("keeps concurrent identical claims at most once", async () => {
      const attempt = attemptFixture();
      const results = await Promise.all([
        Effect.runPromise(claim({ attempt })),
        Effect.runPromise(claim({ attempt })),
      ]);
      const kinds = results.map((result) => result.kind).sort();

      expect(kinds).toEqual(["claimed", "in-progress"]);
    });

    test("enforces the closed vocabularies and UUID format at the database", async () => {
      const attempt = attemptFixture();
      await Effect.runPromise(claim({ attempt }));

      const rejectedSource = Effect.runPromise(
        postgresDatabase.db.insert(standaloneAccessCodeAttemptEvents).values({
          attemptId: newAttemptId(),
          eventKind: "started",
          actor: null,
          actorAccountId: actor.accountId,
          actorAccountEmail: actor.email,
          source: sql`${"operator-console"}`,
          name: accessName,
          deviceId,
          startsAtLocal: window.startsAtLocal,
          endsAtLocal: window.endsAtLocal,
          startsAt: window.startsAt,
          endsAt: window.endsAt,
          variance: 3,
          occurredAt: Temporal.Now.instant(),
        })
      );
      await expect(rejectedSource).rejects.toThrow();

      const rejectedFailureCode = Effect.runPromise(
        postgresDatabase.db.insert(standaloneAccessCodeAttemptEvents).values({
          attemptId: attempt.attemptId,
          eventKind: "rejected",
          actor: null,
          actorAccountId: actor.accountId,
          actorAccountEmail: actor.email,
          source,
          name: accessName,
          deviceId,
          startsAtLocal: window.startsAtLocal,
          endsAtLocal: window.endsAtLocal,
          startsAt: window.startsAt,
          endsAt: window.endsAt,
          variance: 2,
          failureCode: sql`${"provider_said_no"}`,
          occurredAt: Temporal.Now.instant(),
        })
      );
      await expect(rejectedFailureCode).rejects.toThrow();

      const rejectedAttemptId = Effect.runPromise(
        postgresDatabase.db.insert(standaloneAccessCodeAttemptEvents).values({
          attemptId: sql`${"not-a-uuid"}`,
          eventKind: "started",
          actor: null,
          actorAccountId: actor.accountId,
          actorAccountEmail: actor.email,
          source,
          name: accessName,
          deviceId,
          startsAtLocal: window.startsAtLocal,
          endsAtLocal: window.endsAtLocal,
          startsAt: window.startsAt,
          endsAt: window.endsAt,
          variance: 3,
          occurredAt: Temporal.Now.instant(),
        })
      );
      await expect(rejectedAttemptId).rejects.toThrow();
    });

    test("never persists provider PIN material in attempt events", async () => {
      const attempt = attemptFixture();
      await Effect.runPromise(claim({ attempt }));
      await Effect.runPromise(
        attempts.appendTerminal({
          attempt,
          variance: 2,
          eventKind: "created",
          occurredAt: Temporal.Now.instant(),
          providerCredentialId,
        })
      );

      const rows = await loadEvents(attempt.attemptId);
      const serialized = JSON.stringify(rows);
      expect(serialized).not.toContain(pin);
      expect(serialized).not.toMatch(/"pin"/i);
    });

    test("resolves a stale confirmed replay to the durable created winner when a provider completion commits first", async () => {
      const attempt = attemptFixture();
      const staleClaimedAt = Temporal.Now.instant().subtract({ minutes: 5 });
      await Effect.runPromise(claim({ attempt, claimedAt: staleClaimedAt }));

      const barrier = await barrierPool.connect();
      try {
        const completionAt = Temporal.Now.instant();
        await barrier.query("begin");
        await barrier.query(insertRogueCreatedEvent.text, [
          ...insertRogueCreatedEvent.values(attempt.attemptId, completionAt),
        ]);

        const replay = Effect.runPromise(
          claim({
            attempt,
            providerCredentialRemovedAttemptId: attempt.attemptId,
            staleBefore: Temporal.Now.instant(),
          })
        );
        void replay.catch(() => {});
        await waitForPostgresLockWaiter(barrierPool, {
          condition: "locktype = 'transactionid'",
          description:
            "the stale replay to reach the contested terminal insert",
        });

        await barrier.query("commit");
        expect(await replay).toMatchObject({
          kind: "created",
          terminal: { providerCredentialId, name: accessName },
        });
      } finally {
        await barrier.query("rollback").catch(() => {});
        barrier.release();
      }

      expect(await eventKindsOf(attempt.attemptId)).toEqual([
        "created",
        "started",
      ]);
      const rows = await loadEvents(attempt.attemptId);
      expect(
        rows.filter(({ eventKind }) => eventKind === "reconciled")
      ).toHaveLength(0);
    });

    test("never reconciles a stale attempt whose provider completion wins the terminal race", async () => {
      const stale = attemptFixture();
      const staleClaimedAt = Temporal.Now.instant().subtract({ minutes: 5 });
      await Effect.runPromise(
        claim({ attempt: stale, claimedAt: staleClaimedAt })
      );

      const barrier = await barrierPool.connect();
      try {
        await installReconcileBarrier();
        await barrier.query("begin");
        await barrier.query(insertRogueCreatedEvent.text, [
          ...insertRogueCreatedEvent.values(
            stale.attemptId,
            Temporal.Now.instant()
          ),
        ]);
        await barrier.query(
          `select pg_advisory_lock(${reconcileBarrierKey}::bigint)`
        );

        const confirmed = Effect.runPromise(
          claim({
            attempt: attemptFixture(),
            providerCredentialRemovedAttemptId: stale.attemptId,
          })
        );
        void confirmed.catch(() => {});
        await waitForPostgresLockWaiter(barrierPool, {
          condition: `locktype = 'advisory' and classid = (${reconcileBarrierKey}::bigint >> 32)::oid and objid = (${reconcileBarrierKey}::bigint & 4294967295)::oid`,
          description:
            "the confirmed claim to reach the reconciliation barrier",
        });

        await barrier.query("commit");
        await barrier.query(
          `select pg_advisory_unlock(${reconcileBarrierKey}::bigint)`
        );

        expect(await confirmed).toMatchObject({
          kind: "claimed",
          variance: 3,
        });
      } finally {
        await barrier.query("rollback").catch(() => {});
        await barrier
          .query(`select pg_advisory_unlock(${reconcileBarrierKey}::bigint)`)
          .catch(() => {});
        barrier.release();
        await removeReconcileBarrier();
      }

      const events = await loadEvents(stale.attemptId);
      expect(
        events.filter(({ eventKind }) => eventKind === "reconciled")
      ).toHaveLength(0);
      expect(events.some(({ eventKind }) => eventKind === "created")).toBe(
        true
      );
    });

    test("reconciles a confirmed stale replay immediately and rejects a later completion", async () => {
      const attempt = attemptFixture();
      await Effect.runPromise(claim({ attempt }));

      const replay = await Effect.runPromise(
        claim({
          attempt,
          providerCredentialRemovedAttemptId: attempt.attemptId,
          staleBefore: Temporal.Now.instant(),
        })
      );
      expect(replay).toMatchObject({ kind: "reconciled" });
      expect(await eventKindsOf(attempt.attemptId)).toEqual([
        "ambiguous",
        "reconciled",
        "started",
      ]);

      const lateCreated = await Effect.runPromise(
        attempts.appendTerminal({
          attempt,
          variance: 2,
          eventKind: "created",
          occurredAt: Temporal.Now.instant(),
          providerCredentialId,
        })
      );
      expect(lateCreated).toEqual({
        kind: "already-terminal",
        terminal: {
          kind: "ambiguous",
          failureCode: "standalone_attempt_stale",
        },
      });
      expect(await eventKindsOf(attempt.attemptId)).toEqual([
        "ambiguous",
        "reconciled",
        "started",
      ]);
    });
  }
);
