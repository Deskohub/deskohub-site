import { expect, test } from "bun:test";
import {
  checkNightlyQueue,
  deployNightlyWorkers,
  nightlyWorkerPlan,
} from "./nightly-workers";

const inputs = {
  NIGHTLY_COMMIT_SHA: "a".repeat(40),
  NIGHTLY_IMAGE_DIGEST: `sha256:${"b".repeat(64)}`,
  NIGHTLY_DATABASE_VERSION: "23",
  NIGHTLY_SIGNING_VERSION: "2",
  NIGHTLY_PUBLIC_ORIGIN: "https://deskohub-workspace-site-synthetic.vercel.app",

  PREVIEW_DOTYPOS_API_URL_VERSION: "1",
  PREVIEW_DOTYPOS_BRANCH_ID_VERSION: "1",
  PREVIEW_DOTYPOS_CLIENT_ID_VERSION: "1",
  PREVIEW_DOTYPOS_CLIENT_SECRET_VERSION: "1",
  PREVIEW_DOTYPOS_CLOUD_ID_VERSION: "1",
  PREVIEW_DOTYPOS_EMPLOYEE_ID_VERSION: "1",
  PREVIEW_DOTYPOS_REFRESH_TOKEN_VERSION: "1",
  NIGHTLY_GOOGLE_CALENDAR_PRIVATE_KEY_VERSION: "1",
  NIGHTLY_GOOGLE_CALENDAR_SALES_ID_VERSION: "1",
  NIGHTLY_GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL_VERSION: "1",
  NIGHTLY_GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID_VERSION: "1",
};

test("a new leased database version yields a new tagged task destination", () => {
  const plan = nightlyWorkerPlan(inputs);
  const rebound = nightlyWorkerPlan({
    ...inputs,
    NIGHTLY_DATABASE_VERSION: "24",
  });
  expect(plan.publicOrigin).toBe(inputs.NIGHTLY_PUBLIC_ORIGIN);
  expect(plan.tag).toMatch(/^g-[0-9a-f]{16}$/);
  expect(plan.revisionSuffix).toBe(`${plan.tag}-v2`);
  expect(rebound.tasksTaggedOrigin).not.toBe(plan.tasksTaggedOrigin);
  expect(rebound.schedulerOrigin).toBe(plan.schedulerOrigin);
  expect(nightlyWorkerPlan(inputs)).toEqual(plan);
});

test("rejects unpinned bindings and cross-project deployment inputs", () => {
  expect(() =>
    nightlyWorkerPlan({ ...inputs, NIGHTLY_DATABASE_VERSION: "latest" })
  ).toThrow("NIGHTLY_DATABASE_VERSION");
  expect(() =>
    nightlyWorkerPlan({
      ...inputs,
      NIGHTLY_IMAGE_REPOSITORY: "gcr.io/production/backend",
    })
  ).toThrow("sandbox registry");
  expect(() =>
    nightlyWorkerPlan({
      ...inputs,
      NIGHTLY_RUNTIME_EMAIL: [
        "runtime",
        "production.iam.gserviceaccount.com",
      ].join("@"),
    })
  ).toThrow("sandbox service account");
});

const fixtureGcloud =
  (
    plan: ReturnType<typeof nightlyWorkerPlan>,
    calls: string[][],
    options: {
      pendingTask?: boolean;
      pinnedSpecImage?: boolean;
      queue?: { state: string; httpTarget?: { uriOverride: object } };
      revisionDatabaseVersion?: string;
      revisionDatabaseName?: string;
    } = {}
  ) =>
  (args: string[]) => {
    calls.push(args);
    const [product, kind, command, target] = args;
    const result = <A>(value: A) => ({
      exitCode: 0,
      stdout: JSON.stringify(value),
      stderr: "",
    });
    if (product === "tasks" && kind === "list") {
      return {
        exitCode: 0,
        stdout: options.pendingTask ? "pending-task" : "",
        stderr: "",
      };
    }
    if (product === "tasks" && kind === "queues" && command === "describe") {
      return options.queue
        ? result(options.queue)
        : { exitCode: 1, stdout: "", stderr: "NOT_FOUND: queue" };
    }
    if (kind === "services" && command === "describe") {
      return result({
        metadata: {},
        status: {
          traffic: [
            {
              tag: plan.tag,
              revisionName: `${target}-${plan.revisionSuffix}`,
              latestRevision: true,
            },
          ],
        },
      });
    }
    if (kind === "revisions") {
      return result({
        spec: {
          serviceAccountName: plan.runtimeEmail,
          containers: [
            {
              image: options.pinnedSpecImage
                ? plan.image
                : plan.image.split("@")[0],
              env: [
                {
                  name: "DATABASE_URL",
                  valueFrom: {
                    secretKeyRef: {
                      name:
                        options.revisionDatabaseName ??
                        "workspace-nightly-database",
                      key: options.revisionDatabaseVersion ?? "23",
                    },
                  },
                },
              ],
            },
          ],
        },
        status: {
          imageDigest: options.pinnedSpecImage ? undefined : plan.image,
          conditions: [{ type: "Ready", status: "True" }],
        },
      });
    }
    if (command === "get-iam-policy") {
      return result({
        bindings: [
          {
            role: "roles/run.invoker",
            members: [
              `serviceAccount:${target === "workspace-tasks-nightly" ? plan.tasksInvokerEmail : plan.schedulerInvokerEmail}`,
            ],
          },
        ],
      });
    }
    return result({});
  };

test("provisions the queue once and deploys tasks before the scheduler with the same image and binding", () => {
  const plan = nightlyWorkerPlan(inputs);
  const calls: string[][] = [];
  deployNightlyWorkers(plan, fixtureGcloud(plan, calls));
  const queue = calls.find((args) => args[2] === "create");
  const [tasks, scheduler] = calls.filter((args) => args[1] === "deploy");
  expect(queue?.slice(0, 4)).toEqual([
    "tasks",
    "queues",
    "create",
    plan.queueId,
  ]);
  expect(tasks?.slice(0, 3)).toEqual([
    "run",
    "deploy",
    "workspace-tasks-nightly",
  ]);
  expect(scheduler?.slice(0, 3)).toEqual([
    "run",
    "deploy",
    "workspace-scheduler-nightly",
  ]);
  for (const command of [tasks, scheduler]) {
    expect(command).toContain(`--image=${plan.image}`);
    expect(command).toContain("--no-allow-unauthenticated");
    expect(command).toContain("--invoker-iam-check");
    expect(command).toContain("--timeout=300s");
    expect(command).toContain("--memory=1Gi");
    expect(command).toContain("--cpu-throttling");
    expect(command).toContain("--cpu-boost");
    expect(command).toContain(`--revision-suffix=${plan.revisionSuffix}`);
    expect(command).toContain(`--tag=${plan.tag}`);
    expect(command?.find((arg) => arg.startsWith("--set-secrets="))).toContain(
      "DATABASE_URL=workspace-nightly-database:23"
    );
    const environment = command?.find((arg) =>
      arg.startsWith("--set-env-vars=")
    );
    expect(environment).toContain(
      `WORKSPACE_PREVIEW_WORKER_ORIGIN=${plan.tasksTaggedOrigin}`
    );
    expect(environment).toContain(
      `WORKSPACE_AUTOMATION_TASKS_QUEUE_ID=${plan.queueId}`
    );
  }
});

test("reuses a running queue and fails before deploying if queue routing can override per-task URLs", () => {
  const plan = nightlyWorkerPlan(inputs);
  const calls: string[][] = [];
  deployNightlyWorkers(
    plan,
    fixtureGcloud(plan, calls, {
      queue: { state: "RUNNING" },
    })
  );
  expect(calls.some((args) => args[2] === "create")).toBe(false);
  expect(() =>
    deployNightlyWorkers(
      plan,
      fixtureGcloud(plan, [], {
        queue: { state: "RUNNING", httpTarget: { uriOverride: {} } },
      })
    )
  ).toThrow("per-task HTTP target");
});

test("rejects a worker revision connected to a different database secret version", () => {
  const plan = nightlyWorkerPlan(inputs);
  expect(() =>
    deployNightlyWorkers(
      plan,
      fixtureGcloud(plan, [], { revisionDatabaseVersion: "24" })
    )
  ).toThrow("database-secret-version (expected 23, got 24)");
});

test("refuses to roll over a generation with outstanding tasks", () => {
  const calls: string[][] = [];
  const plan = nightlyWorkerPlan(inputs);
  expect(() =>
    deployNightlyWorkers(
      plan,
      fixtureGcloud(plan, calls, {
        queue: { state: "RUNNING" },
        pendingTask: true,
      })
    )
  ).toThrow("still has queued work");
  expect(calls.some((args) => args[1] === "deploy")).toBe(false);
  expect(() =>
    checkNightlyQueue(
      fixtureGcloud(plan, [], {
        queue: { state: "RUNNING" },
        pendingTask: true,
      })
    )
  ).toThrow("still has queued work");
});

test.each(["759037106024", "deskohub-workspace-sandbox"])(
  "accepts a qualified database secret in %s",
  (secretProject) => {
    const plan = nightlyWorkerPlan(inputs);
    deployNightlyWorkers(
      plan,
      fixtureGcloud(plan, [], {
        revisionDatabaseName: `projects/${secretProject}/secrets/workspace-nightly-database`,
      })
    );
  }
);

test("reports both database mismatches for a foreign project and version", () => {
  const plan = nightlyWorkerPlan(inputs);
  expect(() =>
    deployNightlyWorkers(
      plan,
      fixtureGcloud(plan, [], {
        revisionDatabaseName:
          "projects/foreign/secrets/workspace-nightly-database",
        revisionDatabaseVersion: "stable",
      })
    )
  ).toThrow(
    /database-secret-name.*projects\/foreign\/secrets\/workspace-nightly-database.*database-secret-version.*got stable/
  );
});

test("reports a safe gcloud status without exposing the command output", () => {
  const plan = nightlyWorkerPlan(inputs);
  const fixture = fixtureGcloud(plan, []);
  expect(() =>
    deployNightlyWorkers(plan, (args) => {
      if (args[1] === "deploy") {
        return {
          exitCode: 1,
          stdout: "",
          stderr:
            "Deploying...\nERROR: HTTPError 403: Permission denied https://user:password@example.com/?token=private",
        };
      }
      return fixture(args);
    })
  ).toThrow(
    /^gcloud could not deploy workspace-tasks-nightly \(exit 1\): HTTP 403 PERMISSION DENIED$/
  );
});

test("retries a transient Cloud Run IAM write without deploying again", () => {
  const plan = nightlyWorkerPlan(inputs);
  const calls: string[][] = [];
  const fixture = fixtureGcloud(plan, calls);
  let retried = false;
  deployNightlyWorkers(plan, (args) => {
    if (
      !retried &&
      args[2] === "add-iam-policy-binding" &&
      args[3] === "workspace-tasks-nightly"
    ) {
      retried = true;
      return {
        exitCode: 1,
        stdout: "",
        stderr: "ERROR: HTTPError 503: Backend temporarily overloaded",
      };
    }
    return fixture(args);
  });
  expect(retried).toBe(true);
  expect(calls.filter((args) => args[1] === "deploy")).toHaveLength(2);
});

test("stops after the second transient IAM error", () => {
  const plan = nightlyWorkerPlan(inputs);
  const fixture = fixtureGcloud(plan, []);
  let grants = 0;
  expect(() =>
    deployNightlyWorkers(plan, (args) => {
      if (
        args[2] === "add-iam-policy-binding" &&
        args[3] === "workspace-tasks-nightly"
      ) {
        grants++;
        return { exitCode: 1, stdout: "", stderr: "ERROR: ABORTED" };
      }
      return fixture(args);
    })
  ).toThrow("grant invocation of workspace-tasks-nightly (exit 1): ABORTED");
  expect(grants).toBe(2);
});

test("reports all readback mismatches and finds tags after untagged traffic", () => {
  const plan = nightlyWorkerPlan(inputs);
  const fixture = fixtureGcloud(plan, []);
  const revision = `workspace-tasks-nightly-${plan.revisionSuffix}`;
  expect(() =>
    deployNightlyWorkers(plan, (args) => {
      const result = fixture(args);
      if (args[0] !== "run") {
        return result;
      }
      if (args[1] === "services" && args[2] === "describe") {
        result.stdout = JSON.stringify({
          metadata: {
            annotations: { "run.googleapis.com/invoker-iam-disabled": "true" },
          },
          status: {
            traffic: [
              { revisionName: revision },
              { revisionName: revision, tag: "previous-generation" },
              { revisionName: "other-revision", tag: plan.tag },
            ],
          },
        });
      }
      if (args[1] === "revisions") {
        result.stdout = JSON.stringify({
          spec: {
            containers: [
              {
                image: "wrong-image",
                env: [{ name: "DATABASE_URL", value: "private-value" }],
              },
            ],
          },
          status: { conditions: [{ type: "Ready", status: "False" }] },
        });
      }
      if (args[2] === "get-iam-policy") {
        result.stdout = JSON.stringify({
          bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }],
        });
      }
      return result;
    })
  ).toThrow(
    /^(?!.*private-value).*invoker-iam-disabled.*traffic-tag.*previous-generation.*other-revision.*revision-ready.*service-account.*image.*database-secret-name.*database-secret-version.*public-iam.*invoker-iam$/
  );
});

test("accepts an exact digest-pinned image in the revision spec", () => {
  const plan = nightlyWorkerPlan(inputs);
  deployNightlyWorkers(
    plan,
    fixtureGcloud(plan, [], { pinnedSpecImage: true })
  );
});
