import { describe, expect, test } from "bun:test";
import {
  previewEnvironmentQueueTopics,
  previewQueueRetryConfigs,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Cron from "effect/Cron";
import * as Duration from "effect/Duration";
import { sandboxConfig } from "../config/stack-config.test-utils";
import { queueProps } from "../resources/queue-declarations";
import { scheduleJobProps } from "../resources/schedule-declarations";
import {
  cloudTasksLimits,
  type QueueContract,
  workspaceQueueContracts,
} from "./queue-contracts";
import {
  minimumScheduleInterval,
  workspaceScheduleContracts,
  workspaceScheduleTimeZone,
} from "./schedule-contracts";

/** The Vercel queue triggers this stack replaces, read without changing them. */
const vercel: {
  readonly functions: Record<
    string,
    { experimentalTriggers?: ReadonlyArray<{ topic: string }> }
  >;
} = await Bun.file(
  new URL("../../../../apps/deskohub-workspace/vercel.json", import.meta.url)
).json();

const vercelQueues = Object.entries(vercel.functions).flatMap(
  ([file, config]) =>
    (config.experimentalTriggers ?? []).map((trigger) => ({
      topic: trigger.topic,
      handlerPath: `/${file.replace(/^app\//, "").replace(/\/route\.ts$/, "")}`,
    }))
);

const hours = (contractTopic: string) => {
  const contract = workspaceQueueContracts.find(
    (entry) => entry.topic === contractTopic
  );
  return contract?.transportLifetime.kind === "bounded"
    ? Duration.toHours(contract.transportLifetime.maxRetryDuration)
    : contract?.transportLifetime.kind;
};

describe("queue contracts", () => {
  test("per-PR queues keep each Workspace retry policy", () => {
    const expected = Object.fromEntries(
      workspaceQueueContracts
        .filter(({ topic }) =>
          Object.hasOwn(previewEnvironmentQueueTopics, topic)
        )
        .map((contract) => [
          contract.topic,
          queueProps(sandboxConfig, contract).retryConfig,
        ])
    );
    expect(Object.keys(expected).sort()).toEqual(
      Object.keys(previewEnvironmentQueueTopics).sort()
    );
    expect(expected).toEqual(previewQueueRetryConfigs);
  });

  test("one recovery wake can use the full HTTP deadline and scheduling horizon", () => {
    const wake = workspaceQueueContracts.find(
      ({ topic }) => topic === "workspace-recovery-wake"
    );
    if (!wake) throw new Error("Missing recovery queue");
    expect(wake.dispatchDeadline).toEqual(cloudTasksLimits.httpAttemptDeadline);
    expect(wake.maxScheduleDelay).toEqual(cloudTasksLimits.scheduleHorizon);
    expect(queueProps(sandboxConfig, wake).rateLimits).toMatchObject({
      maxConcurrentDispatches: 1,
    });
  });

  test("cover the legacy Vercel queues plus invalidation and recovery", () => {
    expect(workspaceQueueContracts).toHaveLength(8);
    expect(vercelQueues).toHaveLength(6);
    expect(
      workspaceQueueContracts
        .filter(
          ({ topic }) =>
            topic !== "workspace-cache-invalidation" &&
            topic !== "workspace-recovery-wake"
        )
        .map(({ topic, handlerPath }) => ({ topic, handlerPath }))
        .toSorted((a, b) => a.topic.localeCompare(b.topic))
    ).toEqual(vercelQueues.toSorted((a, b) => a.topic.localeCompare(b.topic)));
  });

  test("keep the #1456 transport lifetimes", () => {
    expect({
      campaignSend: hours("workspace-email-campaign-send"),
      automationUnit: hours("workspace-email-automation-unit"),
      fioPoll: hours("workspace-fio-account-poll"),
      latePayment: hours("workspace-late-payment-recovery"),
      paidFulfillment: hours("workspace-paid-fulfillment"),
      holdCleanup: hours("workspace-reservation-hold-cleanup"),
    }).toEqual({
      campaignSend: 48,
      automationUnit: 168,
      fioPoll: 24,
      latePayment: 168,
      paidFulfillment: 24,
      holdCleanup: 1,
    });
  });

  test("stay inside the Cloud Tasks horizon, retention and attempt deadline", () => {
    for (const contract of workspaceQueueContracts) {
      expect(
        Duration.isLessThanOrEqualTo(
          contract.maxScheduleDelay,
          cloudTasksLimits.scheduleHorizon
        )
      ).toBe(true);
      expect(
        Duration.isLessThanOrEqualTo(
          contract.dispatchDeadline,
          cloudTasksLimits.httpAttemptDeadline
        )
      ).toBe(true);
      if (contract.transportLifetime.kind === "bounded") {
        expect(
          Duration.isLessThanOrEqualTo(
            Duration.sum(
              contract.maxScheduleDelay,
              contract.transportLifetime.maxRetryDuration
            ),
            cloudTasksLimits.taskRetention
          )
        ).toBe(true);
      }
    }
    const holdCleanup = workspaceQueueContracts.find(
      (entry) => entry.topic === "workspace-reservation-hold-cleanup"
    );
    expect(holdCleanup && Duration.toDays(holdCleanup.maxScheduleDelay)).toBe(
      7
    );
    // Cloud Tasks counts retries from the first attempt, so the publisher's
    // 7-day clamp from enqueue is an application expiry.
    expect(
      holdCleanup?.absoluteExpiry && Duration.toDays(holdCleanup.absoluteExpiry)
    ).toBe(7);
    // Topics whose Cloud Tasks delivery is not yet safe say what must hold.
    expect(
      workspaceQueueContracts
        .filter((contract) => contract.activationGate !== undefined)
        .map((contract) => contract.topic)
    ).toEqual([]);
  });

  test("keep a queue with an open activation gate without producers", () => {
    const gated = {
      topic: "workspace-gated",
      queueId: "workspace-gated",
      handlerPath: "/api/queues/workspace/gated",
      transportLifetime: { kind: "provider-default" },
      maxScheduleDelay: Duration.zero,
      dispatchDeadline: Duration.seconds(60),
      deliveryKey: "message ID",
      activationGate: "A gate that is still open.",
    } as const;
    // @ts-expect-error A gated queue cannot name producers.
    const withProducers: QueueContract = { ...gated, producers: ["api"] };
    const withoutProducers: QueueContract = { ...gated, producers: [] };
    expect(withProducers.activationGate).toBe(withoutProducers.activationGate);
  });

  test("declare each queue under its contract's ID", () => {
    expect(
      workspaceQueueContracts.map(
        (contract) => queueProps(sandboxConfig, contract).queueId
      )
    ).toEqual(workspaceQueueContracts.map((contract) => contract.queueId));
  });

  test("declare queues with the shared retry policy and a pinned private target", () => {
    const props = workspaceQueueContracts.map((contract) =>
      queueProps(sandboxConfig, contract)
    );
    expect(props.map((queue) => queue.retryConfig)).toEqual([
      {
        maxAttempts: -1,
        maxRetryDuration: "86400s",
        minBackoff: "60s",
        maxBackoff: "900s",
        maxDoublings: 4,
      },
      {
        maxAttempts: -1,
        maxRetryDuration: "172800s",
        minBackoff: "60s",
        maxBackoff: "900s",
        maxDoublings: 4,
      },
      {
        maxAttempts: -1,
        maxRetryDuration: "604800s",
        minBackoff: "60s",
        maxBackoff: "900s",
        maxDoublings: 4,
      },
      {
        maxAttempts: -1,
        maxRetryDuration: "86400s",
        minBackoff: "60s",
        maxBackoff: "900s",
        maxDoublings: 4,
      },
      {
        maxAttempts: -1,
        maxRetryDuration: "604800s",
        minBackoff: "60s",
        maxBackoff: "900s",
        maxDoublings: 4,
      },
      {
        maxAttempts: -1,
        maxRetryDuration: "86400s",
        minBackoff: "60s",
        maxBackoff: "900s",
        maxDoublings: 4,
      },
      {
        maxAttempts: -1,
        maxRetryDuration: "3600s",
        minBackoff: "60s",
        maxBackoff: "900s",
        maxDoublings: 4,
      },
      {
        maxAttempts: 5,
        maxRetryDuration: "3600s",
        minBackoff: "60s",
        maxBackoff: "900s",
        maxDoublings: 4,
      },
    ]);
    for (const [index, queue] of props.entries()) {
      expect(queue.location).toBe("europe-west1");
      expect(queue.httpTarget).toEqual({
        httpMethod: "POST",
        uriOverride: {
          scheme: "HTTPS",
          host: "workspace-tasks-worker-123456789012.europe-west1.run.app",
          port: "443",
          queryOverride: { queryParams: "" },
          pathOverride: {
            path: workspaceQueueContracts[index]?.handlerPath,
          },
          uriOverrideEnforceMode: "ALWAYS",
        },
        oidcToken: {
          serviceAccountEmail: sandboxConfig.serviceAccounts.tasksInvoker,
          audience:
            "https://workspace-tasks-worker-123456789012.europe-west1.run.app",
        },
      });
    }
  });
});

describe("schedule contracts", () => {
  test("run the email automation engine and delivery polling every 15 minutes", () => {
    // The automation engine's tick cadence (`emailAutomationTickMinutes`)
    // assumes this schedule.
    const schedules = new Map(
      workspaceScheduleContracts.map(({ handlerPath, schedule }) => [
        handlerPath,
        schedule,
      ])
    );
    for (const path of [
      "/api/cron/workspace/email-automations",
      "/api/cron/workspace/posthog-email-deliveries",
    ]) {
      expect(schedules.get(path)).toBe("*/15 * * * *");
    }
  });

  describe("let the production database suspend between runs", () => {
    const interval = Duration.toMillis(minimumScheduleInterval);
    const day = Duration.toMillis(Duration.days(1));
    const start = Date.UTC(2026, 0, 1);

    /**
     * The runs of two consecutive days, which include the gap across midnight.
     * Day, month and weekday are ignored: a job limited to some days must
     * still let the database suspend on those days.
     */
    const runsOf = (schedule: string) => {
      const fields = schedule.split(" ");
      expect(fields).toHaveLength(5);
      const [minute, hour] = fields;
      const daily = Cron.parseUnsafe(
        `${minute} ${hour} * * *`,
        workspaceScheduleTimeZone
      );
      const runs: number[] = [];
      for (const run of Cron.sequence(daily, new Date(start - 1))) {
        if (run.getTime() >= start + 2 * day) break;
        runs.push(run.getTime());
      }
      return runs;
    };

    const keepsDatabaseAwake = (schedule: string) => {
      const runs = runsOf(schedule);
      const tooClose = runs.some(
        (run, index) => index > 0 && run - (runs[index - 1] ?? 0) < interval
      );
      // Two runs are one a day, which may start at any minute.
      const offQuarterHour =
        runs.length > 2 && runs.some((run) => run % interval !== 0);
      return tooClose || offQuarterHour;
    };

    test.each(
      workspaceScheduleContracts.map(({ jobId, schedule }) => [jobId, schedule])
    )("%s runs on quarter hours or once a day (%s)", (_jobId, schedule) => {
      expect(keepsDatabaseAwake(schedule)).toBe(false);
    });

    test.each([
      ["every minute", "* * * * *"],
      ["every ten minutes", "*/10 * * * *"],
      ["every other minute on Mondays", "*/2 * * * 1"],
      ["every minute on one day a year", "* * 31 12 *"],
      ["every 15 minutes off the quarter hour", "7,22,37,52 * * * *"],
      ["ten minutes apart across the hour", "0,50 * * * *"],
      ["ten minutes apart across midnight", "0,50 0,23 * * *"],
    ])("rejects a job that runs %s", (_name, schedule) => {
      expect(keepsDatabaseAwake(schedule)).toBe(true);
    });
  });

  test("declare OIDC jobs against the private scheduler worker", () => {
    for (const contract of workspaceScheduleContracts) {
      const job = scheduleJobProps(sandboxConfig, contract);
      expect(job).toMatchObject({
        schedule: contract.schedule,
        timeZone: workspaceScheduleTimeZone,
        paused: false,
        retryConfig: { retryCount: 0 },
        httpTarget: {
          uri: `https://workspace-scheduler-worker-123456789012.europe-west1.run.app${contract.handlerPath}`,
          httpMethod: "GET",
          oidcToken: {
            serviceAccountEmail: sandboxConfig.serviceAccounts.schedulerInvoker,
            audience:
              "https://workspace-scheduler-worker-123456789012.europe-west1.run.app",
          },
        },
      });
    }
  });

  test("keep the route budgets as attempt deadlines", () => {
    expect(
      Object.fromEntries(
        workspaceScheduleContracts.map((contract) => [
          contract.jobId,
          scheduleJobProps(sandboxConfig, contract).attemptDeadline,
        ])
      )
    ).toMatchObject({
      "workspace-reservation-invitees": "60s",
      "workspace-reservation-invitee-notices": "60s",
      "workspace-payment-refunds": "300s",
      "workspace-pass-purchases": "300s",
    });
  });
});
