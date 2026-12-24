import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { previewBackendBranchTag } from "@deskohub/workspace-cloud-run/preview-generation";
import * as Schema from "effect/Schema";
import { sandboxServiceAccount } from "../src/config/stack-config.test-utils";
import {
  type PreviewCandidate,
  previewAutomationQueues,
  previewHoldCleanupQueue,
  previewImageRepository,
  previewProject,
  previewServiceOrigin,
} from "../src/preview/preview-services";
import {
  checkPilotHead,
  checkPreviewOptIns,
  previewApiCalendarSettings,
  previewAutomationQueueSettings,
  previewCandidateFrom,
  previewHoldCleanupQueueSettings,
  previewPaymentQueueSettings,
  previewWorkerProviderSettings,
  requireDrainedQueuePage,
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

// The API's pinned keys the workers open paid orders' sealed state and sign
// reservation links with.
const fulfillmentKeyEnvironment = {
  PREVIEW_CHECKOUT_PAY_STATE_KEYS_VERSION: "41",
  PREVIEW_ACCOUNTING_SNAPSHOT_KEY_ID: "PREVIEW_2026",
  PREVIEW_ACCOUNTING_SNAPSHOT_KEY_VERSION: "42",
  PREVIEW_CAPABILITY_SIGNING_VERSION: "43",
};
const completePaymentEnvironment = {
  ...completeProviderEnvironment,
  ...fulfillmentKeyEnvironment,
};

test("the manual payment queues are a separate exact opt-in on top of worker providers", () => {
  expect(
    previewPaymentQueueSettings(completePaymentEnvironment)
  ).toBeUndefined();
  expect(
    previewPaymentQueueSettings({
      ...completePaymentEnvironment,
      PREVIEW_PAYMENT_QUEUES: "",
    })
  ).toBeUndefined();
  expect(
    previewPaymentQueueSettings({
      ...completePaymentEnvironment,
      PREVIEW_PAYMENT_QUEUES: "enabled",
    })
  ).toBe("enabled");
  for (const optIn of [
    "true",
    "Enabled",
    " enabled",
    "workspace-paid-fulfillment-preview",
  ]) {
    expect(() =>
      checkPreviewOptIns({
        ...completePaymentEnvironment,
        PREVIEW_PAYMENT_QUEUES: optIn,
      })
    ).toThrow("Invalid preview payment queue opt-in");
  }
  const { PREVIEW_WORKER_PROVIDERS: _optIn, ...withoutProviders } =
    completeProviderEnvironment;
  const withoutCalendar = Object.fromEntries(
    Object.entries(withoutProviders).filter(
      ([name]) => !name.startsWith("PREVIEW_GOOGLE_CALENDAR_")
    )
  );
  for (const env of [
    { PREVIEW_PAYMENT_QUEUES: "enabled" },
    { ...withoutCalendar, PREVIEW_PAYMENT_QUEUES: "enabled" },
    { ...apiCalendarEnvironment, PREVIEW_PAYMENT_QUEUES: "enabled" },
  ]) {
    expect(() => checkPreviewOptIns(env)).toThrow(
      "require the worker provider opt-in"
    );
  }
  expect(() =>
    checkPreviewOptIns({
      ...completeProviderEnvironment,
      PREVIEW_SCHEDULER_INVOKER_EMAIL: "",
      PREVIEW_PAYMENT_QUEUES: "enabled",
    })
  ).toThrow("require every Google Calendar and Dotypos version");
  checkPreviewOptIns({
    ...completePaymentEnvironment,
    PREVIEW_AUTOMATION_QUEUE: previewAutomationQueues.manual,
    PREVIEW_PAYMENT_QUEUES: "enabled",
  });
});

test("the manual payment queues fail before the lease without the API's pinned fulfillment keys", () => {
  for (const invalid of [
    { PREVIEW_CHECKOUT_PAY_STATE_KEYS_VERSION: "" },
    { PREVIEW_CHECKOUT_PAY_STATE_KEYS_VERSION: "latest" },
    { PREVIEW_ACCOUNTING_SNAPSHOT_KEY_ID: "" },
    { PREVIEW_ACCOUNTING_SNAPSHOT_KEY_ID: "preview" },
    { PREVIEW_ACCOUNTING_SNAPSHOT_KEY_VERSION: "" },
    { PREVIEW_ACCOUNTING_SNAPSHOT_KEY_VERSION: "0" },
    { PREVIEW_CAPABILITY_SIGNING_VERSION: "" },
    { PREVIEW_CAPABILITY_SIGNING_VERSION: "latest" },
  ]) {
    expect(() =>
      checkPreviewOptIns({
        ...completePaymentEnvironment,
        ...invalid,
        PREVIEW_PAYMENT_QUEUES: "enabled",
      })
    ).toThrow("require the checkout sealed-state version");
  }
  // The keys alone, or with the providers, change no opt-in.
  checkPreviewOptIns(fulfillmentKeyEnvironment);
  expect(
    previewPaymentQueueSettings(completePaymentEnvironment)
  ).toBeUndefined();
});

const completeHoldCleanupEnvironment = {
  ...completePaymentEnvironment,
  PREVIEW_PAYMENT_QUEUES: "enabled",
};

test("the manual hold cleanup queue is a separate exact opt-in on top of the payment queues", () => {
  expect(previewHoldCleanupQueue.queueId).toBe(
    "workspace-reservation-hold-cleanup-preview"
  );
  expect(
    previewHoldCleanupQueueSettings(completeHoldCleanupEnvironment)
  ).toBeUndefined();
  expect(
    previewHoldCleanupQueueSettings({
      ...completeHoldCleanupEnvironment,
      PREVIEW_HOLD_CLEANUP_QUEUE: "",
    })
  ).toBeUndefined();
  expect(
    previewHoldCleanupQueueSettings({
      ...completeHoldCleanupEnvironment,
      PREVIEW_HOLD_CLEANUP_QUEUE: previewHoldCleanupQueue.queueId,
    })
  ).toBe(previewHoldCleanupQueue.queueId);
  for (const queue of [
    "enabled",
    "workspace-reservation-hold-cleanup",
    "workspace-paid-fulfillment-preview",
    previewAutomationQueues.manual,
    ` ${previewHoldCleanupQueue.queueId}`,
  ]) {
    expect(() =>
      checkPreviewOptIns({
        ...completeHoldCleanupEnvironment,
        PREVIEW_HOLD_CLEANUP_QUEUE: queue,
      })
    ).toThrow("Invalid preview hold cleanup queue");
  }
  const { PREVIEW_PAYMENT_QUEUES: _payments, ...withoutPayments } =
    completeHoldCleanupEnvironment;
  const { PREVIEW_WORKER_PROVIDERS: _providers, ...withoutProviders } =
    completeHoldCleanupEnvironment;
  for (const env of [
    { PREVIEW_HOLD_CLEANUP_QUEUE: previewHoldCleanupQueue.queueId },
    {
      ...withoutPayments,
      PREVIEW_HOLD_CLEANUP_QUEUE: previewHoldCleanupQueue.queueId,
    },
    {
      ...completeProviderEnvironment,
      PREVIEW_HOLD_CLEANUP_QUEUE: previewHoldCleanupQueue.queueId,
    },
    {
      ...apiCalendarEnvironment,
      ...fulfillmentKeyEnvironment,
      PREVIEW_HOLD_CLEANUP_QUEUE: previewHoldCleanupQueue.queueId,
    },
  ]) {
    expect(() => checkPreviewOptIns(env)).toThrow(
      "requires the payment queue opt-in"
    );
  }
  // A payment opt-in that is itself incomplete fails with its own reason.
  expect(() =>
    checkPreviewOptIns({
      ...withoutProviders,
      PREVIEW_HOLD_CLEANUP_QUEUE: previewHoldCleanupQueue.queueId,
    })
  ).toThrow("require the worker provider");
  expect(() =>
    checkPreviewOptIns({
      ...completeHoldCleanupEnvironment,
      PREVIEW_ACCOUNTING_SNAPSHOT_KEY_VERSION: "",
      PREVIEW_HOLD_CLEANUP_QUEUE: previewHoldCleanupQueue.queueId,
    })
  ).toThrow("require the checkout sealed-state version");
  checkPreviewOptIns({
    ...completeHoldCleanupEnvironment,
    PREVIEW_AUTOMATION_QUEUE: previewAutomationQueues.manual,
    PREVIEW_HOLD_CLEANUP_QUEUE: previewHoldCleanupQueue.queueId,
  });
});

test("an empty first page with more results does not prove the queue drained", () => {
  requireDrainedQueuePage({});
  requireDrainedQueuePage({ tasks: [], nextPageToken: "" });
  expect(() => requireDrainedQueuePage({ tasks: [{}] })).toThrow("not drained");
  expect(() => requireDrainedQueuePage({ nextPageToken: "more" })).toThrow(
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

const candidateIdentity = {
  pilot,
  workerBaseOrigin: previewServiceOrigin("tasks-worker"),
  databaseEndpoint: "e".repeat(64),
};
const deployEnvironment = {
  VERCEL_DEPLOYMENT_ID: "dpl_synthetic",
  IMAGE_REF: `${previewImageRepository}@sha256:${"0".repeat(64)}`,
  PREVIEW_SIGNING_SECRET_VERSION: "1",
  PREVIEW_PUBLIC_ORIGIN: "https://synthetic-preview.vercel.app",
};
const defaultCandidate = {
  pr: pilot.pr,
  binding: {
    commitSha: pilot.sha,
    deploymentId: "dpl_synthetic",
    branchTag: previewBackendBranchTag(pilot.ref),
    databaseEndpoint: "e".repeat(64),
  },
  neonBranch: pilot.neonBranch,
  image: deployEnvironment.IMAGE_REF,
  signingVersion: "1",
  publicOrigin: deployEnvironment.PREVIEW_PUBLIC_ORIGIN,
  workerBaseOrigin: previewServiceOrigin("tasks-worker"),
};
const candidateOf = (environment: Record<string, string>) =>
  previewCandidateFrom(
    { ...deployEnvironment, ...environment },
    candidateIdentity
  );
const dotyposEnvironment = Object.fromEntries(
  Object.entries(completeProviderEnvironment).filter(([name]) =>
    name.startsWith("PREVIEW_DOTYPOS_")
  )
);
const dotyposVersions = {
  DOTYPOS_API_URL: "1",
  DOTYPOS_BRANCH_ID: "2",
  DOTYPOS_CLIENT_ID: "3",
  DOTYPOS_CLIENT_SECRET: "4",
  DOTYPOS_CLOUD_ID: "5",
  DOTYPOS_EMPLOYEE_ID: "6",
  DOTYPOS_REFRESH_TOKEN: "7",
};
const workerInvokers = {
  tasks: completeProviderEnvironment.PREVIEW_TASKS_INVOKER_EMAIL,
  scheduler: completeProviderEnvironment.PREVIEW_SCHEDULER_INVOKER_EMAIL,
};
const workerOnlyCandidate = {
  ...defaultCandidate,
  workerInvokers,
  dotyposVersions,
  workerProviders: { googleCalendarVersions },
};

// Every row decodes to exactly its settings, so a dropped or cross-wired
// assignment fails the row that names it.
const candidateScenarios: readonly (readonly [
  string,
  Record<string, string>,
  typeof PreviewCandidate.Type,
])[] = [
  ["default off", {}, defaultCandidate],
  [
    "API-only Calendar",
    apiCalendarEnvironment,
    { ...defaultCandidate, apiCalendar: { googleCalendarVersions } },
  ],
  ["worker-only providers", completeProviderEnvironment, workerOnlyCandidate],
  [
    "API Calendar and worker providers",
    { ...completeProviderEnvironment, PREVIEW_API_CALENDAR: "enabled" },
    { ...workerOnlyCandidate, apiCalendar: { googleCalendarVersions } },
  ],
  [
    "manual automation queue",
    {
      ...completeProviderEnvironment,
      PREVIEW_AUTOMATION_QUEUE: previewAutomationQueues.manual,
    },
    {
      ...workerOnlyCandidate,
      automationQueue: previewAutomationQueues.manual,
    },
  ],
  [
    "manual payment queues",
    { ...completePaymentEnvironment, PREVIEW_PAYMENT_QUEUES: "enabled" },
    {
      ...workerOnlyCandidate,
      paymentQueues: "enabled",
      sealedStateKeysVersion: "41",
      accountingSnapshotKey: { keyId: "PREVIEW_2026", version: "42" },
      capabilitySigningVersion: "43",
    },
  ],
  [
    "manual hold cleanup queue",
    {
      ...completeHoldCleanupEnvironment,
      PREVIEW_HOLD_CLEANUP_QUEUE: previewHoldCleanupQueue.queueId,
    },
    {
      ...workerOnlyCandidate,
      paymentQueues: "enabled",
      holdCleanupQueue: previewHoldCleanupQueue.queueId,
      sealedStateKeysVersion: "41",
      accountingSnapshotKey: { keyId: "PREVIEW_2026", version: "42" },
      capabilitySigningVersion: "43",
    },
  ],
  [
    "feature flag overrides",
    {
      PREVIEW_FEATURE_FLAG_OVERRIDES:
        '{"cowork_passes":true,"qr_payments":false}',
    },
    {
      ...defaultCandidate,
      featureFlagOverrides: { cowork_passes: true, qr_payments: false },
    },
  ],
  [
    "worker invokers without providers",
    {
      PREVIEW_TASKS_INVOKER_EMAIL: workerInvokers.tasks,
      PREVIEW_SCHEDULER_INVOKER_EMAIL: workerInvokers.scheduler,
    },
    { ...defaultCandidate, workerInvokers },
  ],
  [
    "Dotypos versions without providers",
    dotyposEnvironment,
    { ...defaultCandidate, dotyposVersions },
  ],
  [
    "cache invalidation",
    {
      PREVIEW_CACHE_INVALIDATION_BYPASS_VERSION: "31",
      PREVIEW_CACHE_INVALIDATION_INVOKER_EMAIL: workerInvokers.tasks,
    },
    {
      ...defaultCandidate,
      cacheInvalidation: {
        bypassVersion: "31",
        invokerEmail: workerInvokers.tasks,
      },
    },
  ],
  [
    "existing checkout and email versions",
    {
      PREVIEW_CAPABILITY_SIGNING_VERSION: "21",
      PREVIEW_EMAIL_API_KEY_VERSION: "22",
      PREVIEW_RESEND_WEBHOOK_SECRET_VERSION: "23",
      PREVIEW_POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET_VERSION: "24",
      PREVIEW_CHECKOUT_PAY_STATE_KEYS_VERSION: "25",
    },
    {
      ...defaultCandidate,
      capabilitySigningVersion: "21",
      emailApiKeyVersion: "22",
      resendWebhookSecretVersion: "23",
      posthogEmailWebhookSigningSecretVersion: "24",
      sealedStateKeysVersion: "25",
    },
  ],
  [
    "Cloudinary and accounting snapshot versions",
    {
      PREVIEW_CLOUDINARY_CLOUD_NAME_VERSION: "26",
      PREVIEW_CLOUDINARY_API_KEY_VERSION: "27",
      PREVIEW_CLOUDINARY_API_SECRET_VERSION: "28",
      PREVIEW_ACCOUNTING_SNAPSHOT_KEY_ID: "SYNTHETIC_KEY",
      PREVIEW_ACCOUNTING_SNAPSHOT_KEY_VERSION: "29",
    },
    {
      ...defaultCandidate,
      cloudinaryVersions: {
        NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "26",
        CLOUDINARY_API_KEY: "27",
        CLOUDINARY_API_SECRET: "28",
      },
      accountingSnapshotKey: { keyId: "SYNTHETIC_KEY", version: "29" },
    },
  ],
];

test("the deploy candidate carries exactly the settings its environment opts into", () => {
  for (const [scenario, environment, expected] of candidateScenarios) {
    // The preflight accepts every environment the deploy accepts.
    checkPreviewOptIns(environment);
    expect({ scenario, candidate: candidateOf(environment) }).toEqual({
      scenario,
      candidate: expected,
    });
  }
});

test("empty settings stay off the candidate", () => {
  expect(
    candidateOf(
      Object.fromEntries(
        [
          "PREVIEW_API_CALENDAR",
          "PREVIEW_WORKER_PROVIDERS",
          "PREVIEW_AUTOMATION_QUEUE",
          "PREVIEW_TASKS_INVOKER_EMAIL",
          "PREVIEW_CAPABILITY_SIGNING_VERSION",
          "PREVIEW_CLOUDINARY_API_KEY_VERSION",
          "PREVIEW_ACCOUNTING_SNAPSHOT_KEY_ID",
          ...Object.keys(dotyposEnvironment),
          ...Object.keys(calendarEnvironment),
        ].map((name) => [name, ""])
      )
    )
  ).toEqual(defaultCandidate);
});

test("the candidate takes identity from the caller, not the environment", () => {
  const candidate = candidateOf({
    PR_NUMBER: "9",
    GIT_SHA: "b".repeat(40),
    GIT_REF: "feature/other",
    NEON_BRANCH_ID: "br-other-branch",
  });
  expect(candidate).toEqual(defaultCandidate);
  expect(
    previewCandidateFrom(deployEnvironment, {
      ...candidateIdentity,
      pilot: { ...pilot, pr: "9", ref: "feature/other" },
    })
  ).toEqual({
    ...defaultCandidate,
    pr: "9",
    binding: {
      ...defaultCandidate.binding,
      branchTag: previewBackendBranchTag("feature/other"),
    },
  });
});

test("the deploy rejects the same opt-ins as the preflight", () => {
  for (const environment of [
    { ...calendarEnvironment, PREVIEW_API_CALENDAR: "yes" },
    { ...completeProviderEnvironment, PREVIEW_WORKER_PROVIDERS: "true" },
    calendarEnvironment,
    { ...apiCalendarEnvironment, PREVIEW_GOOGLE_CALENDAR_SALES_ID_VERSION: "" },
    { ...completeProviderEnvironment, PREVIEW_TASKS_INVOKER_EMAIL: "" },
    {
      ...apiCalendarEnvironment,
      PREVIEW_AUTOMATION_QUEUE: previewAutomationQueues.manual,
    },
    {
      ...completeProviderEnvironment,
      PREVIEW_AUTOMATION_QUEUE: previewAutomationQueues.nightly,
    },
    {
      ...completePaymentEnvironment,
      PREVIEW_HOLD_CLEANUP_QUEUE: previewHoldCleanupQueue.queueId,
    },
    {
      ...completeHoldCleanupEnvironment,
      PREVIEW_HOLD_CLEANUP_QUEUE: "workspace-reservation-hold-cleanup",
    },
  ]) {
    let preflight = "";
    try {
      checkPreviewOptIns(environment);
    } catch (error) {
      preflight = error instanceof Error ? error.message : "";
    }
    expect(preflight).not.toBe("");
    expect(() => candidateOf(environment)).toThrow(preflight);
  }
});

test("partial or invalid deploy settings fail with the fixed candidate message", () => {
  const message =
    "The preview candidate is missing an approved image, deployment or database binding";
  const partialSettings: readonly Record<string, string>[] = [
    { VERCEL_DEPLOYMENT_ID: "" },
    { IMAGE_REF: `${previewImageRepository}:latest` },
    { PREVIEW_SIGNING_SECRET_VERSION: "" },
    { PREVIEW_PUBLIC_ORIGIN: "https://synthetic-preview-git-main.vercel.app" },
    { PREVIEW_TASKS_INVOKER_EMAIL: workerInvokers.tasks },
    { PREVIEW_CACHE_INVALIDATION_BYPASS_VERSION: "31" },
    { PREVIEW_CLOUDINARY_API_KEY_VERSION: "27" },
    { PREVIEW_DOTYPOS_CLIENT_ID_VERSION: "3" },
    { PREVIEW_ACCOUNTING_SNAPSHOT_KEY_ID: "SYNTHETIC_KEY" },
    { PREVIEW_EMAIL_API_KEY_VERSION: "latest" },
    {
      PREVIEW_TASKS_INVOKER_EMAIL: workerInvokers.tasks,
      PREVIEW_SCHEDULER_INVOKER_EMAIL: workerInvokers.scheduler,
      PREVIEW_CACHE_INVALIDATION_BYPASS_VERSION: "31",
      PREVIEW_CACHE_INVALIDATION_INVOKER_EMAIL: workerInvokers.scheduler,
    },
  ];
  for (const environment of partialSettings) {
    expect(() => candidateOf(environment)).toThrow(message);
  }
  for (const identity of [
    { ...candidateIdentity, databaseEndpoint: undefined },
    { ...candidateIdentity, workerBaseOrigin: "https://example.run.app" },
  ]) {
    expect(() => previewCandidateFrom(deployEnvironment, identity)).toThrow(
      message
    );
  }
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

test.each(["not json", "[]", '{"cowork_passes":"on"}'])(
  "rejects %s as feature flag overrides before publication",
  (overrides) => {
    expect(() =>
      checkPreviewOptIns({ PREVIEW_FEATURE_FLAG_OVERRIDES: overrides })
    ).toThrow("must be a JSON object of booleans");
  }
);

const WorkflowStep = Schema.Struct({
  name: Schema.String,
  id: Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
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

const workflowStepIndex = (
  predicate: (step: typeof WorkflowStep.Type) => boolean
) => {
  const index = workflow.jobs.apply.steps.findIndex(predicate);
  expect(index).toBeGreaterThanOrEqual(0);
  return index;
};

test("the workflow validates every opt-in before the branch lease and image publication", () => {
  const { env, steps } = workflow.jobs.apply;
  const preflight = workflowStepIndex(({ run }) =>
    Boolean(run?.endsWith("backend-preview.ts check-opt-ins"))
  );
  expect(steps[preflight]?.if).toBe("inputs.operation == 'deploy'");
  expect(preflight).toBeLessThan(workflowStepIndex(({ id }) => id === "lease"));
  expect(preflight).toBeLessThan(
    workflowStepIndex(({ id }) => id === "publish")
  );
  for (const name of [
    "API_CALENDAR",
    "WORKER_PROVIDERS",
    "AUTOMATION_QUEUE",
    "PAYMENT_QUEUES",
    "HOLD_CLEANUP_QUEUE",
    "FEATURE_FLAG_OVERRIDES",
    "CHECKOUT_PAY_STATE_KEYS_VERSION",
    "ACCOUNTING_SNAPSHOT_KEY_ID",
    "ACCOUNTING_SNAPSHOT_KEY_VERSION",
    "CAPABILITY_SIGNING_VERSION",
    ...Object.keys(googleCalendarVersions).map((key) => `${key}_VERSION`),
  ]) {
    expect(env[`PREVIEW_${name}`]).toBe(
      `\${{ vars.WORKSPACE_BACKEND_PREVIEW_${name} }}`
    );
  }
});

test("the workflow checks the provisioned services with reads only after Google auth and before publication", () => {
  const { steps } = workflow.jobs.apply;
  const readiness = workflowStepIndex(
    ({ run }) =>
      run ===
      "bun packages/workspace-infrastructure/scripts/backend-preview.ts check-readiness"
  );
  const publish = workflowStepIndex(({ id }) => id === "publish");
  const step = steps[readiness];
  expect(step?.if).toBe("inputs.operation == 'deploy'");
  expect(workflowStepIndex(({ id }) => id === "lease")).toBeLessThan(readiness);
  expect(workflowStepIndex(({ id }) => id === "google-auth")).toBeLessThan(
    readiness
  );
  expect(readiness).toBeLessThan(publish);
  // Only already-authorized read credentials and the approved branch ID.
  expect(step?.env).toEqual({
    GH_TOKEN: `\${{ github.token }}`,
    GOOGLE_ACCESS_TOKEN: `\${{ steps.google-auth.outputs.access_token }}`,
    NEON_BRANCH_ID: `\${{ vars.WORKSPACE_BACKEND_PREVIEW_NEON_BRANCH_ID }}`,
  });
  // The PR head is still rechecked immediately before publication.
  expect(steps[publish - 1]?.run).toBe(
    "node .github/actions/workspace-backend-preview/target.mjs recheck"
  );
});
