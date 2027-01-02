import { beforeEach, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { withdrawalIdSchema } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import {
  layerCallerContextClient,
  WithdrawalRpcs,
} from "@deskohub/workspace-rpc";
import { Clock, type Duration, Effect, Fiber, Layer, Option } from "effect";
import { RpcTest } from "effect/rpc";
import { TestClock } from "effect/testing";
import { WorkspaceDatabase } from "../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import {
  makeRecordingWorkspaceDatabase,
  makeTestDatabaseClient,
  rowValues,
} from "../../db/recording-database.test-utils";
import { contractWithdrawals } from "../../db/schema";
import {
  QueueMessageSendError,
  QueuePublisher,
} from "../../shared/backend/queue/queue-publisher";
import { reservationInvalidationTags } from "../../shared/frontend-invalidation-queue";
import { previewExternalProviders } from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import { ordinaryHostStatement } from "../../shared/preview-host-markers.test-utils";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
} from "../../shared/preview-runtime.test-utils";
import { workspaceHost } from "../../shared/workspace-host";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import {
  RequireCustomerLive,
  WorkspaceSessionAuthority,
} from "../account/auth/rpc-session";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import {
  contractWithdrawalFixture,
  contractWithdrawalRowFixture,
} from "./backend/contract-withdrawal.test-utils";
import { WithdrawalService } from "./backend/withdrawal.service";
import {
  WithdrawalRecording,
  WithdrawalUnavailableError,
} from "./backend/withdrawal-recording";
import { makeWithdrawalRpcHandlers } from "./withdrawal-rpc-handlers";

/** When the shortest caller, a preview's website, gives up on a call. */
const callerGivesUpAfter = 25;

const accountId = customerAccountIdSchema.make("synthetic-account");
const receiptEmail = testEmailAddress("withdrawal-settlement-deadline");
const contract = { kind: "reservation", id: "synthetic-reservation" } as const;
const submittedAt = Temporal.Instant.from("2026-06-02T08:00:00Z");
const id = withdrawalIdSchema.make("0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11");
const recorded = contractWithdrawalFixture({
  id,
  contract,
  accountId,
  submittedAt,
  settlementClaimedAt: submittedAt,
});
const withdrawn = {
  result: {
    status: "withdrawn",
    recorded: true,
    receipt: { withdrawalId: id, receiptEmail },
  },
};

/** Work that never ends, and needs seconds to clean up when interrupted. */
const stuckWithSlowRollback = Effect.never.pipe(
  Effect.onInterrupt(() => Effect.sleep("7 seconds"))
);

/** The ledger's row of the recorded withdrawal, over its real repository. */
const makeLedger = async () => {
  let claimedAt: Temporal.Instant | null = submittedAt;
  let settledAt: Temporal.Instant | null = null;
  const row = () =>
    rowValues(
      contractWithdrawals,
      contractWithdrawalRowFixture({
        id,
        contractId: contract.id,
        customerAccountId: accountId,
        submittedAt,
        settledAt,
        settlementClaimedAt: claimedAt,
      })
    );
  const { layer } = await makeRecordingWorkspaceDatabase((sql, params) => {
    if (sql.startsWith("select")) return [row()];
    // Every claim update names the claim it replaces last.
    const held = Temporal.Instant.from(String(params.at(-1)));
    if (!claimedAt?.equals(held)) return [];
    claimedAt = Temporal.Instant.from(String(params[0]));
    return [row()];
  });
  return {
    layer,
    claimedAt: () => claimedAt,
    settle: Effect.sync(() => {
      settledAt = Temporal.Now.instant();
      claimedAt = null;
    }),
  };
};

let recordingTakes: Duration.Input = 0;
let settlement: Effect.Effect<void, WithdrawalUnavailableError> = Effect.void;
const settledInRequest: string[] = [];
const queued: unknown[] = [];
beforeEach(() => {
  recordingTakes = 0;
  settlement = Effect.void;
  settledInRequest.length = 0;
  queued.length = 0;
});

const handlers = makeWithdrawalRpcHandlers(
  Layer.mock(WithdrawalRecording, {
    record: () =>
      Effect.succeed({
        withdrawal: recorded,
        recorded: true,
        receiptEmail,
      }).pipe(Effect.delay(recordingTakes)),
  }),
  Layer.mock(WithdrawalService, {
    settleRecorded: (input) =>
      Effect.suspend(() => {
        settledInRequest.push(input.contract.id);
        return settlement;
      }),
  })
);

const ordinaryHost = Layer.merge(
  ordinaryHostStatement,
  configured({ WORKSPACE_DEPLOYMENT_STAGE: "production" })
);
const runtime = runtimeFor(2382, "api");
const { dotypos } = makePreviewHarness("withdrawal-deadline");
const installedPreview = Layer.mergeAll(
  workspaceHost("installed-preview"),
  configured({
    ...runtimeSettingsFor(runtime),
    POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({ online_withdrawal: true }),
  }),
  previewExternalProviders({
    role: "api",
    binding: bindingFor(runtime),
    checkoutPayment: "mock",
    dotypos,
  })
);

/** A turn of the real event loop, for the promises between two sleeps. */
const turn = Effect.promise(() => new Promise((done) => setTimeout(done)));

/**
 * Withdraws through the real caller middleware and handlers, and returns the
 * answer and its second, unless the caller gives up first.
 */
const withdraw = ({
  host = ordinaryHost,
  database,
  sessionLookup = 0,
  publish,
}: {
  readonly host?: typeof ordinaryHost | typeof installedPreview;
  readonly database: Layer.Layer<WorkspaceDatabase>;
  readonly sessionLookup?: Duration.Input;
  readonly publish: QueuePublisher["Service"]["publish"];
}) => {
  const program = Effect.gen(function* () {
    const withTestClock = Effect.runPromiseWith(yield* Effect.context());
    const authority = Layer.succeed(WorkspaceSessionAuthority, {
      getSession: () =>
        withTestClock(
          Effect.as(Effect.sleep(sessionLookup), {
            user: {
              id: accountId,
              email: receiptEmail,
              emailVerified: true,
              name: "Synthetic Customer",
              createdAt: new Date(0),
              updatedAt: new Date(0),
            },
          })
        ),
    });
    const started = yield* Clock.currentTimeMillis;
    const request = yield* RpcTest.makeClient(WithdrawalRpcs).pipe(
      Effect.flatMap((client) =>
        client["Withdrawals.record"]({ contract, refundTermsKey: "terms" })
      ),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          handlers,
          CallerContextLive,
          RequireCustomerLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "en-US",
            clientAddress: Option.none(),
            userAgent: Option.none(),
            cookie: "__Secure-better-auth.session_token=synthetic",
          })
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              host,
              authority,
              database,
              Layer.mock(ReviewAccounts, {
                isReviewAccount: () => Effect.succeed(false),
              }),
              // Any use of a lock in the request crashes it.
              Layer.mock(WorkspaceDatabaseAdvisoryLock, {}),
              Layer.succeed(QueuePublisher, { publish })
            )
          )
        )
      ),
      Effect.flatMap((answer) =>
        Effect.map(Clock.currentTimeMillis, (now) => ({
          answer,
          seconds: (now - started) / 1000,
        }))
      ),
      Effect.forkChild
    );
    yield* turn;
    for (let step = 0; step < callerGivesUpAfter * 4; step++) {
      yield* TestClock.adjust("250 millis");
      yield* turn;
    }
    const exit = request.pollUnsafe();
    if (exit === undefined) {
      yield* Effect.forkDetach(Fiber.interrupt(request));
      throw new Error("The caller gave up without an answer");
    }
    return yield* exit;
  });
  return Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));
};

/** A queue that takes the message, and what its worker does `after`. */
const queueing =
  (
    after: Effect.Effect<void> = Effect.void
  ): QueuePublisher["Service"]["publish"] =>
  ({ message }) =>
    Effect.sync(() => {
      queued.push(message);
    }).pipe(
      Effect.andThen(Effect.forkDetach(after)),
      Effect.as("published" as const)
    );

test("the answer comes as soon as the worker has settled the withdrawal", async () => {
  const ledger = await makeLedger();
  const { answer, seconds } = await withdraw({
    database: ledger.layer,
    publish: queueing(Effect.andThen(Effect.sleep("3 seconds"), ledger.settle)),
  });
  expect(answer).toMatchObject({
    ...withdrawn,
    // The next page must show the booking the worker cancelled.
    invalidated: [...reservationInvalidationTags],
  });
  expect(seconds).toBeWithin(3, 5);
  expect(settledInRequest).toEqual([]);
});

test("a settlement that waits behind another job still answers as withdrawn, also after a slow session lookup", async () => {
  const ledger = await makeLedger();
  const { answer } = await withdraw({
    database: ledger.layer,
    sessionLookup: "7 seconds",
    publish: queueing(),
  });
  expect(answer).toMatchObject({ ...withdrawn, invalidated: [] });
  // The message carries the claim the request holds, and only the message.
  expect(ledger.claimedAt()?.equals(submittedAt)).toBe(false);
  expect(queued).toEqual([
    { withdrawal: { id, claimedAt: ledger.claimedAt()?.toString() } },
  ]);
  expect(settledInRequest).toEqual([]);
});

test.each([
  ["a stalled queue", () => Effect.never],
  ["a stalled queue that closes slowly", () => stuckWithSlowRollback],
] as const)(
  "a slow recording and %s still get an answer, and give the claim back",
  async (_, publish) => {
    const ledger = await makeLedger();
    recordingTakes = "18 seconds";
    const { answer } = await withdraw({ database: ledger.layer, publish });
    expect(answer).toMatchObject(withdrawn);
    expect(ledger.claimedAt()).toEqual(submittedAt);
  }
);

test("a queue that is down gives the claim back without a wait", async () => {
  const ledger = await makeLedger();
  const { answer, seconds } = await withdraw({
    database: ledger.layer,
    publish: ({ topic }) => Effect.fail(new QueueMessageSendError({ topic })),
  });
  expect(answer).toMatchObject(withdrawn);
  expect(seconds).toBeLessThan(2);
  expect(ledger.claimedAt()).toEqual(submittedAt);
});

test("a recording that used up the request leaves its claim to the website and the schedule", async () => {
  const ledger = await makeLedger();
  recordingTakes = "21 seconds";
  const { answer } = await withdraw({
    database: ledger.layer,
    publish: queueing(),
  });
  expect(answer).toMatchObject(withdrawn);
  expect(queued).toEqual([]);
  expect(ledger.claimedAt()).toEqual(submittedAt);
});

test("a database that stalls after the recording, and closes slowly, does not hold the answer", async () => {
  const database = Layer.effect(
    WorkspaceDatabase,
    Effect.map(
      makeTestDatabaseClient(stuckWithSlowRollback),
      WorkspaceDatabase.make
    )
  );
  const { answer } = await withdraw({ database, publish: queueing() });
  expect(answer).toMatchObject(withdrawn);
});

test.each([
  ["never ends and rolls back slowly", stuckWithSlowRollback],
  [
    "fails",
    Effect.fail(
      new WithdrawalUnavailableError({ message: "Synthetic.", cause: null })
    ),
  ],
] as const)(
  "an installed preview answers although its own settlement %s",
  async (_, stuck) => {
    const ledger = await makeLedger();
    settlement = stuck;
    const { answer } = await withdraw({
      host: installedPreview,
      database: ledger.layer,
      sessionLookup: "7 seconds",
      publish: queueing(),
    });
    expect(answer).toMatchObject(withdrawn);
    expect(settledInRequest).toEqual([contract.id]);
    expect(queued).toEqual([]);
  }
);
