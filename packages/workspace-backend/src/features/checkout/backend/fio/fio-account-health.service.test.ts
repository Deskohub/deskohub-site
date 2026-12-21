import { describe, expect, mock, test } from "bun:test";
import { cloudLoggingRecord } from "@deskohub/workspace-telemetry/cloud-logging";
import {
  Duration,
  Effect,
  Layer,
  Logger,
  type LogLevel,
  Redacted,
  References,
} from "effect";
import { makeRecordingWorkspaceDatabase } from "../../../../db/recording-database.test-utils";
import type { fioAccountPolls } from "../../../../db/schema/fio-account-polls";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import {
  FioAccountHealth,
  fioHealthHealthyTtlMs,
  fioHealthProbeTimeout,
  fioHealthReadCooldownSeconds,
  fioHealthUnhealthyTtlMs,
} from "./fio-account-health.service";
import { FioAccountPollRepository } from "./fio-account-poll.repository";
import { FioAccounts } from "./fio-accounts.service";
import {
  FioHistoryAccessRequired,
  FioMovements,
  type FioPeriod,
  FioRejected,
  FioUnavailable,
} from "./fio-movements.service";

type PollRow = typeof fioAccountPolls.$inferSelect;

const accountKey = "a".repeat(64);
const account = { accountNumber: "2303459272", bankCode: "2010" };
const readToken = Redacted.make("synthetic-read-token");

const makeHarness = async (options?: {
  readonly initialRow?: Partial<PollRow>;
  readonly configured?: boolean;
  readonly hasPayableAttempts?: boolean;
  readonly lockAvailable?: boolean;
  readonly readPeriod?: FioMovements["Service"]["readPeriod"];
  readonly startIso?: string;
}) => {
  let now = Temporal.Instant.from(options?.startIso ?? "2026-12-21T10:00:00Z");
  const rows = new Map<string, PollRow>();
  if (options?.initialRow) {
    rows.set(accountKey, {
      accountKey,
      firstDemandDate: "2026-12-16",
      coveredThrough: null,
      deliveryId: null,
      deliveryExpiresAt: null,
      readId: null,
      readNotBefore: null,
      healthStatus: null,
      healthCheckedAt: null,
      consecutivePollFailures: 0,
      ...options.initialRow,
    });
  }

  let lockAvailable = options?.lockAvailable ?? true;
  let hasPayableAttempts = options?.hasPayableAttempts ?? false;
  const probes: Array<Pick<FioPeriod, "from" | "to" | "timeout">> = [];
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
          serviceRole: "api",
          revisionSha: "synthetic-rev",
          deploymentId: "synthetic-deploy",
        },
        entry
      ),
    });
  });

  const pollsLayer = Layer.succeed(FioAccountPollRepository, {
    initialize: (key) =>
      Effect.sync(() => {
        if (rows.has(key)) return false;
        rows.set(key, {
          accountKey: key,
          firstDemandDate: now
            .toZonedDateTimeISO("Europe/Prague")
            .toPlainDate()
            .toString(),
          coveredThrough: null,
          deliveryId: null,
          deliveryExpiresAt: null,
          readId: null,
          readNotBefore: null,
          healthStatus: null,
          healthCheckedAt: null,
          consecutivePollFailures: 0,
        });
        return true;
      }),
    lock: (key) => Effect.sync(() => rows.get(key)),
    lockIfAvailable: (key) =>
      Effect.sync(() => (lockAvailable ? rows.get(key) : undefined)),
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
  });

  const recording = await makeRecordingWorkspaceDatabase();
  const layer = FioAccountHealth.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        recording.layer,
        pollsLayer,
        Layer.succeed(FioAccounts, {
          getReceivingAccount: (key) =>
            key === accountKey && (options?.configured ?? true)
              ? { accountKey, account, readToken }
              : undefined,
          getDefaultReceivingAccount: () => undefined,
          getReceivingAccountDisplay: () => undefined,
        }),
        Layer.mock(QrPaymentRepository)({
          hasPayableAttempts: () => Effect.sync(() => hasPayableAttempts),
        }),
        Layer.succeed(FioMovements, {
          readPeriod: (period) =>
            Effect.suspend(() => {
              probes.push({
                from: period.from,
                to: period.to,
                timeout: period.timeout,
              });
              return readPeriodImpl(period);
            }),
        })
      )
    )
  );

  const check = () =>
    Effect.runPromise(
      Effect.flatMap(FioAccountHealth, (health) =>
        health.isAccountHealthy(accountKey)
      ).pipe(
        Effect.provide(
          Layer.merge(
            layer,
            Logger.layer([logger], { mergeWithExisting: false })
          )
        )
      )
    );

  return {
    check,
    probes,
    logs,
    row: () => rows.get(accountKey),
    advanceMs: (ms: number) => {
      now = now.add({ milliseconds: ms });
    },
    setLockAvailable: (available: boolean) => {
      lockAvailable = available;
    },
    setHasPayableAttempts: (payable: boolean) => {
      hasPayableAttempts = payable;
    },
    setReadPeriod: (impl: FioMovements["Service"]["readPeriod"]) => {
      readPeriodImpl = impl;
    },
    mutateRow: (mutate: (row: PollRow) => PollRow) => {
      const current = rows.get(accountKey);
      if (current) rows.set(accountKey, mutate(current));
    },
  };
};

describe("FioAccountHealth", () => {
  test("probes Fio once on cold state, caches healthy for 15 minutes, and re-probes after expiry", async () => {
    const harness = await makeHarness();

    expect(await harness.check()).toBe(true);
    expect(harness.probes).toEqual([
      { from: "2026-12-21", to: "2026-12-21", timeout: fioHealthProbeTimeout },
    ]);
    expect(harness.row()?.healthStatus).toBe("healthy");
    expect(harness.row()?.readNotBefore?.getTime()).toBe(
      Temporal.Instant.from("2026-12-21T10:00:00Z").add({
        seconds: fioHealthReadCooldownSeconds,
      }).epochMilliseconds
    );

    // Within the 15-minute healthy TTL, no new Fio calls happen.
    harness.advanceMs(fioHealthHealthyTtlMs - 1_000);
    expect(await harness.check()).toBe(true);
    expect(harness.probes).toHaveLength(1);

    // Once expired, a fresh probe runs.
    harness.advanceMs(2_000);
    expect(await harness.check()).toBe(true);
    expect(harness.probes).toHaveLength(2);
  });

  test("records unhealthy, logs error, debounces for 5 minutes, and recovers once Fio succeeds", async () => {
    const harness = await makeHarness({
      readPeriod: () => Effect.fail(new FioUnavailable({ reason: "timeout" })),
    });

    expect(await harness.check()).toBe(false);
    expect(harness.row()?.healthStatus).toBe("unhealthy");
    expect(harness.probes).toHaveLength(1);
    expect(
      harness.logs.some(
        (entry) =>
          entry.level === "Error" &&
          entry.event === "fio_health_check_failed" &&
          entry.cloudRecord.severity === "ERROR" &&
          entry.cloudRecord.event === "fio_health_check_failed"
      )
    ).toBe(true);

    // Stays unhealthy without re-probing during the 5-minute cooldown.
    harness.advanceMs(fioHealthUnhealthyTtlMs - 1_000);
    expect(await harness.check()).toBe(false);
    expect(harness.probes).toHaveLength(1);

    // Recovers cleanly once cooldown expires and Fio responds.
    harness.advanceMs(2_000);
    harness.setReadPeriod(() => Effect.succeed([]));
    expect(await harness.check()).toBe(true);
    expect(harness.row()?.healthStatus).toBe("healthy");
    expect(harness.probes).toHaveLength(2);
  });

  test("treats FioRejected and FioHistoryAccessRequired as unhealthy", async () => {
    for (const failure of [
      new FioRejected({ reason: "http-status", httpStatus: 403 }),
      new FioHistoryAccessRequired(),
    ]) {
      const harness = await makeHarness({
        readPeriod: () => Effect.fail(failure),
      });
      expect(await harness.check()).toBe(false);
      expect(harness.row()?.healthStatus).toBe("unhealthy");
    }
  });

  test("skips calling Fio and fails closed when the 35s read cooldown is active", async () => {
    const harness = await makeHarness({
      initialRow: {
        healthStatus: "healthy",
        healthCheckedAt: new Date("2026-12-16T10:00:00Z"),
        readNotBefore: new Date("2026-12-21T10:00:20Z"),
      },
    });

    expect(await harness.check()).toBe(false);
    expect(harness.probes).toHaveLength(0);
  });

  test("avoids lock stampedes by failing closed when another caller holds the poll lock", async () => {
    const harness = await makeHarness({ lockAvailable: false });

    expect(await harness.check()).toBe(false);
    expect(harness.probes).toHaveLength(0);
  });

  test("refreshes firstDemandDate only when no coverage, delivery, or payable attempts exist", async () => {
    const idleHarness = await makeHarness({
      initialRow: {
        firstDemandDate: "2026-10-01",
        coveredThrough: null,
        deliveryId: null,
      },
      hasPayableAttempts: false,
    });
    expect(await idleHarness.check()).toBe(true);
    expect(idleHarness.row()?.firstDemandDate).toBe("2026-12-21");

    const activeHarness = await makeHarness({
      initialRow: {
        firstDemandDate: "2026-10-01",
        coveredThrough: null,
        deliveryId: null,
      },
      hasPayableAttempts: true,
    });
    expect(await activeHarness.check()).toBe(true);
    expect(activeHarness.row()?.firstDemandDate).toBe("2026-10-01");
  });

  test("returns false without querying Fio when the account is unconfigured", async () => {
    const readPeriod = mock(() => Effect.succeed([]));
    const harness = await makeHarness({
      configured: false,
      readPeriod,
    });

    expect(await harness.check()).toBe(false);
    expect(readPeriod).not.toHaveBeenCalled();
  });

  test("uses a short 4-second timeout constant", () => {
    expect(Duration.toMillis(fioHealthProbeTimeout)).toBe(4_000);
  });

  test("preserves consecutivePollFailures on a successful probe", async () => {
    const harness = await makeHarness({
      initialRow: {
        healthStatus: "healthy",
        healthCheckedAt: new Date("2026-12-21T09:00:00Z"),
        consecutivePollFailures: 2,
      },
    });

    expect(await harness.check()).toBe(true);
    expect(harness.row()?.healthStatus).toBe("healthy");
    expect(harness.row()?.consecutivePollFailures).toBe(2);
  });

  test("does not re-offer QR while an active poller delivery is degraded, but recovers once idle", async () => {
    const harness = await makeHarness({
      initialRow: {
        deliveryId: "01a29856-47dc-71a6-853d-3585593ed870",
        healthStatus: "unhealthy",
        healthCheckedAt: new Date("2026-12-21T09:00:00Z"),
        consecutivePollFailures: 1,
      },
    });

    // Even past the 5-minute unhealthy TTL, an active degraded poller keeps QR hidden without probing.
    expect(await harness.check()).toBe(false);
    expect(harness.probes).toHaveLength(0);

    // Once the poller retires (deliveryId cleared), a fresh probe can recover health.
    harness.mutateRow((row) => ({ ...row, deliveryId: null }));
    expect(await harness.check()).toBe(true);
    expect(harness.probes).toHaveLength(1);
    expect(harness.row()?.healthStatus).toBe("healthy");
    expect(harness.row()?.consecutivePollFailures).toBe(1);
  });

  test("does not let an in-flight probe overwrite a newer poller escalation", async () => {
    const harness = await makeHarness({
      initialRow: {
        healthStatus: "healthy",
        healthCheckedAt: new Date("2026-12-21T09:00:00Z"),
        consecutivePollFailures: 2,
      },
    });
    harness.setReadPeriod(() =>
      Effect.sync(() => {
        harness.advanceMs(1_000);
        harness.mutateRow((row) => ({
          ...row,
          deliveryId: "01a29856-47dc-71a6-853d-3585593ed870",
          healthStatus: "unhealthy",
          healthCheckedAt: new Date("2026-12-21T10:00:01Z"),
          consecutivePollFailures: 3,
        }));
        return [];
      })
    );

    expect(await harness.check()).toBe(false);
    expect(harness.row()?.healthStatus).toBe("unhealthy");
    expect(harness.row()?.consecutivePollFailures).toBe(3);
  });
});
