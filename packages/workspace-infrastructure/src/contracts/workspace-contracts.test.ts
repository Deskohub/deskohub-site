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

  test("cover the legacy Vercel queues and the Cloud Tasks invalidation queue", () => {
    expect(workspaceQueueContracts).toHaveLength(7);
    expect(vercelQueues).toHaveLength(6);
    expect(
      workspaceQueueContracts
        .filter(({ topic }) => topic !== "workspace-cache-invalidation")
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
    const start = Date.UTC(2026, 0, 1) - 1;

    /** Every run in two days, which includes the gap across midnight. */
    const runsOf = (schedule: string) => {
      const runs: number[] = [];
      for (const run of Cron.sequence(
        Cron.parseUnsafe(schedule, workspaceScheduleTimeZone),
        new Date(start)
      )) {
        if (run.getTime() > start + 2 * day) break;
        runs.push(run.getTime());
      }
      return runs;
    };

    test.each(
      workspaceScheduleContracts.map(({ jobId, schedule }) => [jobId, schedule])
    )("%s runs at most every 15 minutes (%s)", (_jobId, schedule) => {
      const runs = runsOf(schedule);
      const gaps = runs.slice(1).map((run, index) => run - (runs[index] ?? 0));
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(interval);
    });

    test("jobs that run several times a day share the quarter hours", () => {
      const offQuarterHour = workspaceScheduleContracts.filter(
        ({ schedule }) => {
          const runs = runsOf(schedule);
          return runs.length > 2 && runs.some((run) => run % interval !== 0);
        }
      );
      expect(offQuarterHour).toEqual([]);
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
