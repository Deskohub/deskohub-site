import { describe, expect, test } from "bun:test";
import { cloudLoggingRecord } from "@deskohub/workspace-telemetry/cloud-logging";
import {
  Effect,
  Layer,
  Logger,
  type LogLevel,
  Redacted,
  References,
} from "effect";
import { makeRecordingWorkspaceDatabase } from "../../../../db/recording-database.test-utils";
import type { fioAccountPolls } from "../../../../db/schema/fio-account-polls";
import { QueuePublisher } from "../../../../shared/backend/queue/queue-publisher";
import { FioPaymentSettlementService } from "../payment/fio-payment-settlement.service";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import { FioAccountPollRepository } from "./fio-account-poll.repository";
import {
  FioAccountPoller,
  fioPollFailureEscalationThreshold,
} from "./fio-account-poller.service";
import { FioAccounts } from "./fio-accounts.service";
import {
  FioHistoryAccessRequired,
  FioMovements,
  FioRejected,
  FioUnavailable,
} from "./fio-movements.service";

type PollRow = typeof fioAccountPolls.$inferSelect;

const accountKey = "b".repeat(64);
const deliveryId = "01a29856-47dc-71a6-853d-3585593ed870";
const account = { accountNumber: "2303459272", bankCode: "2010" };
const readToken = Redacted.make("synthetic-poller-token");

const makePollerHarness = async (options?: {
  readonly readPeriod?: FioMovements["Service"]["readPeriod"];
  readonly initialRow?: Partial<PollRow>;
}) => {
  let now = Temporal.Instant.from("2026-12-21T10:00:00Z");
  const rows = new Map<string, PollRow>([
    [
      accountKey,
      {
        accountKey,
        firstDemandDate: "2026-12-21",
        coveredThrough: null,
        deliveryId,
        deliveryExpiresAt: new Date("2026-12-21T10:20:00Z"),
        readId: null,
        readNotBefore: null,
        healthStatus: "healthy",
        healthCheckedAt: new Date("2026-12-21T09:55:00Z"),
        consecutivePollFailures: 0,
        ...options?.initialRow,
      },
    ],
  ]);
  let readPeriodImpl: FioMovements["Service"]["readPeriod"] =
    options?.readPeriod ?? (() => Effect.succeed([]));
  const logs: Array<{
    readonly level: LogLevel.LogLevel;
    readonly message: unknown;
    readonly event: unknown;
    readonly cloudRecord: ReturnType<typeof cloudLoggingRecord>;
  }> = [];

  const logger = Logger.make((entry) => {
    const annotations = entry.fiber.getRef(References.CurrentLogAnnotations);
    logs.push({
      level: entry.logLevel,
      message: entry.message,
      event: annotations.event,
      cloudRecord: cloudLoggingRecord(
        {
          deploymentStage: "production",
          serviceRole: "tasks-worker",
          revisionSha: "synthetic-rev",
          deploymentId: "synthetic-deploy",
        },
        entry
      ),
    });
  });

  const recording = await makeRecordingWorkspaceDatabase();
  const layer = FioAccountPoller.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        recording.layer,
        Layer.succeed(FioAccountPollRepository, {
          initialize: () => Effect.succeed(false),
          lock: (key) => Effect.sync(() => rows.get(key)),
          lockIfAvailable: (key) => Effect.sync(() => rows.get(key)),
          lockDelivery: (key) => Effect.sync(() => rows.get(key)),
          readHealthSnapshot: (key) =>
            Effect.sync(() => ({ poll: rows.get(key), now })),
          currentTime: () => Effect.sync(() => now),
          update: (key, changes) =>
            Effect.sync(() => {
              const current = rows.get(key);
              if (!current) return;
              rows.set(key, { ...current, ...changes });
            }),
        }),
        Layer.succeed(FioAccounts, {
          getReceivingAccount: (key) =>
            key === accountKey ? { accountKey, account, readToken } : undefined,
          getDefaultReceivingAccount: () => undefined,
          getReceivingAccountDisplay: () => undefined,
        }),
        Layer.mock(QrPaymentRepository)({
          hasPayableAttempts: () => Effect.succeed(true),
        }),
        Layer.succeed(FioMovements, {
          readPeriod: (period) => readPeriodImpl(period),
        }),
        Layer.mock(FioPaymentSettlementService)({
          retryPendingDispatch: () => Effect.void,
          recordMovement: () => Effect.void,
        }),
        Layer.succeed(QueuePublisher, {
          publish: () => Effect.succeed("published" as const),
        })
      )
    )
  );

  const consume = () =>
    Effect.runPromise(
      Effect.flatMap(FioAccountPoller, (poller) =>
        poller.consume({ accountKey, deliveryId })
      ).pipe(
        Effect.result,
        Effect.provide(
          Layer.merge(
            layer,
            Logger.layer([logger], { mergeWithExisting: false })
          )
        )
      )
    );

  return {
    consume,
    logs,
    row: () => rows.get(accountKey),
    advanceSeconds: (seconds: number) => {
      now = now.add({ seconds });
    },
    setReadPeriod: (impl: FioMovements["Service"]["readPeriod"]) => {
      readPeriodImpl = impl;
    },
  };
};

describe("FioAccountPoller health tracking and failure escalation", () => {
  test("escalates transient provider_unavailable from WARN to ERROR and marks unhealthy on the 3rd consecutive failure", async () => {
    const harness = await makePollerHarness({
      readPeriod: () => Effect.fail(new FioUnavailable({ reason: "timeout" })),
    });

    // Failure 1 & 2: stay at WARN, keep previous healthStatus, increment counter.
    for (
      let attempt = 1;
      attempt < fioPollFailureEscalationThreshold;
      attempt++
    ) {
      await harness.consume();
      expect(harness.row()?.consecutivePollFailures).toBe(attempt);
      expect(harness.row()?.healthStatus).toBe("healthy");
      expect(
        harness.logs.filter((entry) => entry.level === "Error")
      ).toHaveLength(0);
      // Clear readNotBefore / readId to simulate backoff elapsing before retry.
      harness.advanceSeconds(120);
    }

    // Failure 3: escalates to ERROR and flips healthStatus to unhealthy.
    await harness.consume();
    expect(harness.row()?.consecutivePollFailures).toBe(
      fioPollFailureEscalationThreshold
    );
    expect(harness.row()?.healthStatus).toBe("unhealthy");
    expect(
      harness.logs.filter(
        (entry) =>
          entry.level === "Error" &&
          entry.event === "fio_poll_degraded" &&
          entry.cloudRecord.severity === "ERROR" &&
          entry.cloudRecord.event === "fio_poll_degraded"
      )
    ).toHaveLength(1);

    // Subsequent successful poll restores healthy and resets consecutivePollFailures.
    harness.advanceSeconds(120);
    harness.setReadPeriod(() => Effect.succeed([]));
    const recovery = await harness.consume();
    expect(recovery._tag).toBe("Success");
    expect(harness.row()?.healthStatus).toBe("healthy");
    expect(harness.row()?.consecutivePollFailures).toBe(0);
  });

  test("escalates immediately to ERROR and unhealthy on FioRejected and FioHistoryAccessRequired", async () => {
    for (const failure of [
      new FioRejected({ reason: "http-status", httpStatus: 403 }),
      new FioHistoryAccessRequired(),
    ]) {
      const harness = await makePollerHarness({
        readPeriod: () => Effect.fail(failure),
      });
      await harness.consume();
      expect(harness.row()?.healthStatus).toBe("unhealthy");
      expect(harness.row()?.consecutivePollFailures).toBe(1);
      expect(
        harness.logs.filter((entry) => entry.level === "Error")
      ).toHaveLength(1);
    }
  });

  test("does not increment consecutivePollFailures on FioPollNotDue", async () => {
    const harness = await makePollerHarness({
      initialRow: {
        readNotBefore: new Date("2026-12-21T10:05:00Z"),
        consecutivePollFailures: 0,
      },
    });
    const result = await harness.consume();
    expect(result._tag).toBe("Failure");
    expect(harness.row()?.consecutivePollFailures).toBe(0);
    expect(harness.row()?.healthStatus).toBe("healthy");
  });
});
