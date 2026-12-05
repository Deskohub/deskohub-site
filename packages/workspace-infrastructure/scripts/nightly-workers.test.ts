import { expect, test } from "bun:test";
import { deployNightlyWorkers, nightlyWorkerPlan } from "./nightly-workers";

const inputs = {
  NIGHTLY_COMMIT_SHA: "a".repeat(40),
  NIGHTLY_IMAGE_DIGEST: `sha256:${"b".repeat(64)}`,
  NIGHTLY_DATABASE_VERSION: "23",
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
  expect(plan.tag).toMatch(/^g-[0-9a-f]{16}$/);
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
      NIGHTLY_RUNTIME_EMAIL: "runtime@production.iam.gserviceaccount.com",
    })
  ).toThrow("sandbox service account");
});

test("provisions the queue once and deploys tasks before the scheduler with the same image and binding", () => {
  const plan = nightlyWorkerPlan(inputs);
  const calls: string[][] = [];
  deployNightlyWorkers(plan, (args) => {
    calls.push(args);
    return args[2] === "describe"
      ? { exitCode: 1, stdout: "", stderr: "NOT_FOUND: queue" }
      : { exitCode: 0, stdout: "", stderr: "" };
  });
  const [, queue, tasks, scheduler] = calls;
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
    expect(command).toContain(`--revision-suffix=${plan.tag}`);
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
  deployNightlyWorkers(plan, (args) => {
    calls.push(args);
    return { exitCode: 0, stdout: '{"state":"RUNNING"}', stderr: "" };
  });
  expect(calls.map((args) => args.slice(0, 2))).toEqual([
    ["tasks", "queues"],
    ["run", "deploy"],
    ["run", "deploy"],
  ]);
  expect(() =>
    deployNightlyWorkers(plan, () => ({
      exitCode: 0,
      stdout: '{"state":"RUNNING","httpTarget":{"uriOverride":{}}}',
      stderr: "",
    }))
  ).toThrow("per-task HTTP target");
});
