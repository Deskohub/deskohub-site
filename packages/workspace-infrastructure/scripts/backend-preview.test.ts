import { expect, test } from "bun:test";
import { sandboxServiceAccount } from "../src/config/stack-config.test-utils";
import {
  previewAutomationQueues,
  previewProject,
} from "../src/preview/preview-services";
import {
  checkPilotHead,
  previewAutomationQueueSettings,
  previewWorkerProviderSettings,
  requireDrainedAutomationPage,
} from "./backend-preview";

const pilot = {
  pr: "8",
  sha: "a".repeat(40),
  ref: "feature/generation",
  neonBranch: "br-synthetic-test-branch",
};

const github =
  (state: "open" | "closed", { sha = pilot.sha, id = 1015951989 } = {}) =>
  async (url: string, init: RequestInit) => {
    expect(url).toBe(
      "https://api.github.com/repos/Deskohub/deskohub-site/pulls/8"
    );
    expect(init.redirect).toBe("error");
    return Response.json({
      state,
      draft: false,
      head: { ref: pilot.ref, sha, repo: { id } },
    });
  };

test("a closed-head cleanup cannot act on a reopened PR or a stale commit", async () => {
  await checkPilotHead(
    pilot,
    "closed",
    github("closed"),
    "synthetic-github-token"
  );
  await expect(
    checkPilotHead(pilot, "closed", github("open"), "synthetic-github-token")
  ).rejects.toThrow("moved or changed state");
  await expect(
    checkPilotHead(
      pilot,
      "closed",
      github("closed", { sha: "b".repeat(40) }),
      "synthetic-github-token"
    )
  ).rejects.toThrow("moved or changed state");
});

test("a deploy cannot act on a closed head or fork", async () => {
  await checkPilotHead(pilot, "open", github("open"), "synthetic-github-token");
  await expect(
    checkPilotHead(pilot, "open", github("closed"), "synthetic-github-token")
  ).rejects.toThrow("moved or changed state");
  await expect(
    checkPilotHead(
      pilot,
      "open",
      github("open", { id: 11 }),
      "synthetic-github-token"
    )
  ).rejects.toThrow("not internal");
});

const completeProviderEnvironment = {
  PREVIEW_WORKER_PROVIDERS: "enabled",
  PREVIEW_TASKS_INVOKER_EMAIL: sandboxServiceAccount(
    "synthetic-tasks",
    previewProject
  ),
  PREVIEW_SCHEDULER_INVOKER_EMAIL: sandboxServiceAccount(
    "synthetic-scheduler",
    previewProject
  ),
  PREVIEW_SIGNING_SECRET_VERSION: "1",
  ...Object.fromEntries(
    [
      "API_URL",
      "BRANCH_ID",
      "CLIENT_ID",
      "CLIENT_SECRET",
      "CLOUD_ID",
      "EMPLOYEE_ID",
      "REFRESH_TOKEN",
    ].map((field, index) => [
      `PREVIEW_DOTYPOS_${field}_VERSION`,
      String(index + 1),
    ])
  ),
  PREVIEW_GOOGLE_CALENDAR_PRIVATE_KEY_VERSION: "11",
  PREVIEW_GOOGLE_CALENDAR_SALES_ID_VERSION: "12",
  PREVIEW_GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL_VERSION: "13",
  PREVIEW_GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID_VERSION: "14",
};

test("worker providers stay off without the explicit opt-in, even with Dotypos and invokers", () => {
  const { PREVIEW_WORKER_PROVIDERS: _optIn, ...existing } =
    completeProviderEnvironment;
  const withoutCalendar = Object.fromEntries(
    Object.entries(existing).filter(
      ([name]) => !name.startsWith("PREVIEW_GOOGLE_CALENDAR_")
    )
  );
  expect(previewWorkerProviderSettings(withoutCalendar)).toBeUndefined();
  expect(
    previewWorkerProviderSettings({
      ...withoutCalendar,
      PREVIEW_WORKER_PROVIDERS: "",
    })
  ).toBeUndefined();
  expect(() => previewWorkerProviderSettings(existing)).toThrow(
    "require the worker provider opt-in"
  );
});

test("the worker provider opt-in requires every pinned version and both invokers", () => {
  expect(previewWorkerProviderSettings(completeProviderEnvironment)).toEqual({
    googleCalendarVersions: {
      GOOGLE_CALENDAR_PRIVATE_KEY: "11",
      GOOGLE_CALENDAR_SALES_ID: "12",
      GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: "13",
      GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "14",
    },
  });
  for (const missing of [
    "PREVIEW_GOOGLE_CALENDAR_SALES_ID_VERSION",
    "PREVIEW_DOTYPOS_REFRESH_TOKEN_VERSION",
    "PREVIEW_TASKS_INVOKER_EMAIL",
    "PREVIEW_SCHEDULER_INVOKER_EMAIL",
  ]) {
    expect(() =>
      previewWorkerProviderSettings({
        ...completeProviderEnvironment,
        [missing]: "",
      })
    ).toThrow("require every Google Calendar and Dotypos version");
  }
  for (const optIn of ["true", "1", "Enabled"]) {
    expect(() =>
      previewWorkerProviderSettings({
        ...completeProviderEnvironment,
        PREVIEW_WORKER_PROVIDERS: optIn,
      })
    ).toThrow("Invalid preview worker provider opt-in");
  }
});

test("provider preflight rejects unpinned versions and shared invokers", () => {
  for (const invalid of [
    { PREVIEW_SIGNING_SECRET_VERSION: "" },
    { PREVIEW_GOOGLE_CALENDAR_PRIVATE_KEY_VERSION: "latest" },
    { PREVIEW_DOTYPOS_EMPLOYEE_ID_VERSION: "0" },
    {
      PREVIEW_TASKS_INVOKER_EMAIL:
        completeProviderEnvironment.PREVIEW_SCHEDULER_INVOKER_EMAIL,
    },
  ]) {
    expect(() =>
      previewWorkerProviderSettings({
        ...completeProviderEnvironment,
        ...invalid,
      })
    ).toThrow("Preview worker providers require");
  }
});

test("the manual automation queue is a separate exact opt-in on top of worker providers", () => {
  expect(
    previewAutomationQueueSettings(completeProviderEnvironment)
  ).toBeUndefined();
  expect(
    previewAutomationQueueSettings({
      ...completeProviderEnvironment,
      PREVIEW_AUTOMATION_QUEUE: "",
    })
  ).toBeUndefined();
  expect(
    previewAutomationQueueSettings({
      ...completeProviderEnvironment,
      PREVIEW_AUTOMATION_QUEUE: previewAutomationQueues.manual,
    })
  ).toBe(previewAutomationQueues.manual);
  for (const queue of [
    previewAutomationQueues.nightly,
    "workspace-email-automation-unit",
    "enabled",
    ` ${previewAutomationQueues.manual}`,
  ]) {
    expect(() =>
      previewAutomationQueueSettings({
        ...completeProviderEnvironment,
        PREVIEW_AUTOMATION_QUEUE: queue,
      })
    ).toThrow("Invalid preview automation queue");
  }
  const { PREVIEW_WORKER_PROVIDERS: _optIn, ...withoutProviders } =
    completeProviderEnvironment;
  const withoutCalendar = Object.fromEntries(
    Object.entries(withoutProviders).filter(
      ([name]) => !name.startsWith("PREVIEW_GOOGLE_CALENDAR_")
    )
  );
  expect(() =>
    previewAutomationQueueSettings({
      ...withoutCalendar,
      PREVIEW_AUTOMATION_QUEUE: previewAutomationQueues.manual,
    })
  ).toThrow("requires the worker provider opt-in");
  expect(() =>
    previewAutomationQueueSettings({
      ...completeProviderEnvironment,
      PREVIEW_SCHEDULER_INVOKER_EMAIL: "",
      PREVIEW_AUTOMATION_QUEUE: previewAutomationQueues.manual,
    })
  ).toThrow("require every Google Calendar and Dotypos version");
});

test("an empty first page with more results does not prove the queue drained", () => {
  requireDrainedAutomationPage({});
  requireDrainedAutomationPage({ tasks: [], nextPageToken: "" });
  expect(() => requireDrainedAutomationPage({ tasks: [{}] })).toThrow(
    "not drained"
  );
  expect(() => requireDrainedAutomationPage({ nextPageToken: "more" })).toThrow(
    "not drained"
  );
});
