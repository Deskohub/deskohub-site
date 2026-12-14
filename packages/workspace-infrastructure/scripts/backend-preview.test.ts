import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import * as Schema from "effect/Schema";
import { sandboxServiceAccount } from "../src/config/stack-config.test-utils";
import {
  previewAutomationQueues,
  previewProject,
} from "../src/preview/preview-services";
import {
  checkPilotHead,
  checkPreviewOptIns,
  previewApiCalendarSettings,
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
    "require the worker provider or API Calendar opt-in"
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

const calendarEnvironment = Object.fromEntries(
  Object.entries(completeProviderEnvironment).filter(([name]) =>
    name.startsWith("PREVIEW_GOOGLE_CALENDAR_")
  )
);
const googleCalendarVersions = {
  GOOGLE_CALENDAR_PRIVATE_KEY: "11",
  GOOGLE_CALENDAR_SALES_ID: "12",
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: "13",
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "14",
};
const apiCalendarEnvironment = {
  ...calendarEnvironment,
  PREVIEW_API_CALENDAR: "enabled",
};

test("the API Calendar opt-in needs only the dedicated calendar versions", () => {
  expect(previewApiCalendarSettings({})).toBeUndefined();
  expect(
    previewApiCalendarSettings({ PREVIEW_API_CALENDAR: "" })
  ).toBeUndefined();
  expect(previewApiCalendarSettings(apiCalendarEnvironment)).toEqual({
    googleCalendarVersions,
  });
  expect(previewWorkerProviderSettings(apiCalendarEnvironment)).toBeUndefined();
  checkPreviewOptIns(apiCalendarEnvironment);
  // Worker-only keeps Calendar off the API.
  expect(
    previewApiCalendarSettings(completeProviderEnvironment)
  ).toBeUndefined();
});

test("both opt-ins pin the same calendar versions on the API and workers", () => {
  const both = {
    ...completeProviderEnvironment,
    PREVIEW_API_CALENDAR: "enabled",
  };
  expect(previewApiCalendarSettings(both)).toEqual(
    previewWorkerProviderSettings(both)
  );
  checkPreviewOptIns(both);
  checkPreviewOptIns({
    ...both,
    PREVIEW_AUTOMATION_QUEUE: previewAutomationQueues.manual,
  });
});

test("the API Calendar opt-in rejects invalid values and partial or unpinned versions", () => {
  for (const optIn of ["true", "1", "Enabled", " enabled"]) {
    expect(() =>
      checkPreviewOptIns({
        ...calendarEnvironment,
        PREVIEW_API_CALENDAR: optIn,
      })
    ).toThrow("Invalid preview API Calendar opt-in");
  }
  for (const invalid of [
    { PREVIEW_GOOGLE_CALENDAR_SALES_ID_VERSION: "" },
    { PREVIEW_GOOGLE_CALENDAR_PRIVATE_KEY_VERSION: "latest" },
    { PREVIEW_GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID_VERSION: "0" },
    { PREVIEW_GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL_VERSION: "01" },
  ]) {
    expect(() =>
      checkPreviewOptIns({ ...apiCalendarEnvironment, ...invalid })
    ).toThrow("requires every Google Calendar version");
  }
  expect(() => checkPreviewOptIns({ PREVIEW_API_CALENDAR: "enabled" })).toThrow(
    "requires every Google Calendar version"
  );
});

test("stray calendar versions and a queue without worker providers fail the preflight", () => {
  expect(() => checkPreviewOptIns(calendarEnvironment)).toThrow(
    "require the worker provider or API Calendar opt-in"
  );
  expect(() =>
    checkPreviewOptIns({
      PREVIEW_GOOGLE_CALENDAR_SALES_ID_VERSION: "12",
    })
  ).toThrow("require the worker provider or API Calendar opt-in");
  expect(() =>
    checkPreviewOptIns({
      ...apiCalendarEnvironment,
      PREVIEW_AUTOMATION_QUEUE: previewAutomationQueues.manual,
    })
  ).toThrow("requires the worker provider opt-in");
});

const script = fileURLToPath(new URL("./backend-preview.ts", import.meta.url));
const runPreflight = async (environment: Record<string, string>) => {
  const child = Bun.spawn([process.execPath, script, "check-opt-ins"], {
    env: { PATH: process.env.PATH ?? "", ...environment },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

test("the preflight command passes complete opt-ins and fails closed with a fixed message", async () => {
  for (const environment of [
    {},
    apiCalendarEnvironment,
    completeProviderEnvironment,
    { ...completeProviderEnvironment, PREVIEW_API_CALENDAR: "enabled" },
  ]) {
    expect(await runPreflight(environment)).toEqual({
      exitCode: 0,
      stdout: "",
      stderr: "",
    });
  }
  for (const [environment, message] of [
    [calendarEnvironment, "require the worker provider or API Calendar opt-in"],
    [
      {
        ...apiCalendarEnvironment,
        PREVIEW_GOOGLE_CALENDAR_SALES_ID_VERSION: "",
      },
      "requires every Google Calendar version",
    ],
    [
      { ...calendarEnvironment, PREVIEW_API_CALENDAR: "yes" },
      "Invalid preview API Calendar opt-in",
    ],
  ] as const) {
    const result = await runPreflight(environment);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stderr).not.toContain("workspace-backend-preview-google");
  }
});

const WorkflowStep = Schema.Struct({
  name: Schema.String,
  id: Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
});
const Workflow = Schema.Struct({
  jobs: Schema.Struct({
    apply: Schema.Struct({
      env: Schema.Record(Schema.String, Schema.String),
      steps: Schema.Array(WorkflowStep),
    }),
  }),
});
const workflow = Schema.decodeUnknownSync(Workflow)(
  Bun.YAML.parse(
    await Bun.file(
      fileURLToPath(
        new URL(
          "../../../.github/workflows/workspace-backend-preview.yml",
          import.meta.url
        )
      )
    ).text()
  )
);

test("the workflow validates every opt-in before the branch lease and image publication", () => {
  const { env, steps } = workflow.jobs.apply;
  const indexOf = (predicate: (step: typeof WorkflowStep.Type) => boolean) => {
    const index = steps.findIndex(predicate);
    expect(index).toBeGreaterThanOrEqual(0);
    return index;
  };
  const preflight = indexOf(({ run }) =>
    Boolean(run?.endsWith("backend-preview.ts check-opt-ins"))
  );
  expect(steps[preflight]?.if).toBe("inputs.operation == 'deploy'");
  expect(preflight).toBeLessThan(indexOf(({ id }) => id === "lease"));
  expect(preflight).toBeLessThan(indexOf(({ id }) => id === "publish"));
  for (const name of [
    "API_CALENDAR",
    "WORKER_PROVIDERS",
    "AUTOMATION_QUEUE",
    ...Object.keys(googleCalendarVersions).map((key) => `${key}_VERSION`),
  ]) {
    expect(env[`PREVIEW_${name}`]).toBe(
      `\${{ vars.WORKSPACE_BACKEND_PREVIEW_${name} }}`
    );
  }
});
