import { expect, test } from "bun:test";
import {
  previewBackendBranchTag,
  previewFrontendOrigin,
  taggedCloudRunOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { makeBucketState } from "alchemy/State/BucketState";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { sandboxServiceAccount } from "../config/stack-config.test-utils";
import {
  canResumePreviewSeed,
  legacySeedRolesFrom,
  PreviewQueueReadback,
  PreviewServiceReadback,
  PreviewStackStateRow,
  previewCacheQueue,
  previewCacheQueueOwner,
  previewManualQueues,
  previewQueueName,
  previewQueuesToDrain,
  previewSnapshotFence,
  previewStackQueues,
  requireOwnedServices,
  requirePreviewCacheGrantRetention,
  requirePreviewCacheQueueOwner,
  requirePreviewInvokerPolicy,
  requirePreviewManualQueue,
  requirePreviewTasksInvokerUsers,
  requireTaskInvokerOwnership,
  resolvePreviewServiceOrigin,
  verifyPreviewRouting,
  versionFromAppliedCandidate,
} from "./preview-deployment";
import {
  previewReadback as readback,
  previewReadbackSnapshot as snapshot,
} from "./preview-readback.test-utils";
import {
  legacyPreviewSeedRevision,
  PreviewCandidate,
  type PreviewRole,
  PreviewTarget,
  previewAutomationQueues,
  previewCacheInvalidationQueue,
  previewCacheInvokerGrants,
  previewCacheStackResources,
  previewDatabaseSecret,
  previewGenerationLabel,
  previewHoldCleanupQueue,
  previewImageRepository,
  previewInvokerOwnerLabel,
  previewPaymentQueues,
  previewProject,
  previewRevision,
  previewRoles,
  previewRuntimeAccounts,
  previewSeedRevision,
  previewServiceProps,
  previewServices,
  previewStackName,
  previewStackStateKey,
  previewStage,
  previewStateBucket,
  previewTrafficTag,
  previewWorkerTag,
  stackManagedTasksInvoker,
} from "./preview-services";

const originFor = (role: PreviewRole) =>
  `https://${previewServices[role]}-759037106024.europe-west1.run.app`;

const a: PreviewTarget = {
  pr: "8",
  binding: {
    commitSha: "a".repeat(40),
    deploymentId: "dpl_previewA",
    branchTag: previewBackendBranchTag("feature/preview"),
    databaseEndpoint: "d".repeat(64),
  },
  neonBranch: "br-synthetic-preview",
  image: `${previewImageRepository}@sha256:${"e".repeat(64)}`,
  signingVersion: "3",
  publicOrigin: "https://workspace-immutable-a.vercel.app",
  emailApiKeyVersion: "8",
  databaseVersion: "5",
  workerBaseOrigin: originFor("tasks-worker"),
};

const b: PreviewTarget = {
  ...a,
  binding: {
    ...a.binding,
    commitSha: "b".repeat(40),
    deploymentId: "dpl_previewB",
  },
  databaseVersion: "6",
  publicOrigin: "https://workspace-immutable-b.vercel.app",
};

test("pins email webhook secrets to the API preview revision", () => {
  const target = {
    ...a,
    resendWebhookSecretVersion: "13",
    posthogEmailWebhookSigningSecretVersion: "14",
  };
  const names = [
    "RESEND_WEBHOOK_SECRET",
    "POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET",
  ];
  for (const role of previewRoles) {
    const service = readback(role, target);
    const bindings = service.template?.containers[0]?.env?.filter(({ name }) =>
      names.includes(name)
    );
    expect(bindings).toEqual(
      role === "api"
        ? [
            {
              name: "RESEND_WEBHOOK_SECRET",
              valueSource: {
                secretKeyRef: {
                  secret: "workspace-backend-preview-resend-webhook-secret",
                  version: "13",
                },
              },
            },
            {
              name: "POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET",
              valueSource: {
                secretKeyRef: {
                  secret:
                    "workspace-backend-preview-posthog-email-webhook-signing-secret",
                  version: "14",
                },
              },
            },
          ]
        : []
    );
    verifyPreviewRouting(role, service, target);
  }
  expect(previewRevision("api", target)).not.toBe(previewRevision("api", a));
  expect(() =>
    versionFromAppliedCandidate(snapshot(target), {
      ...target,
      resendWebhookSecretVersion: "15",
    })
  ).toThrow("different backend candidate");
});

const dotyposVersions = {
  DOTYPOS_API_URL: "13",
  DOTYPOS_BRANCH_ID: "14",
  DOTYPOS_CLIENT_ID: "15",
  DOTYPOS_CLIENT_SECRET: "16",
  DOTYPOS_CLOUD_ID: "17",
  DOTYPOS_EMPLOYEE_ID: "18",
  DOTYPOS_REFRESH_TOKEN: "19",
};

test("requires all preview Dotypos versions when configured", () => {
  const valid = Schema.is(PreviewCandidate);
  expect(valid(a)).toBe(true);
  expect(valid({ ...a, dotyposVersions })).toBe(true);
  expect(valid({ ...a, dotyposVersions: { DOTYPOS_API_URL: "13" } })).toBe(
    false
  );
  expect(
    valid({
      ...a,
      dotyposVersions: { ...dotyposVersions, DOTYPOS_REFRESH_TOKEN: "latest" },
    })
  ).toBe(false);
});

test("pins Dotypos secrets only on the API and rejects a different version on retry", () => {
  const target = { ...a, dotyposVersions };
  for (const role of previewRoles) {
    const service = readback(role, target);
    const bindings = service.template?.containers[0]?.env?.filter(({ name }) =>
      name.startsWith("DOTYPOS_")
    );
    expect(bindings).toEqual(
      role === "api"
        ? Object.entries(dotyposVersions).map(([name, version]) => ({
            name,
            valueSource: {
              secretKeyRef: {
                secret: `workspace-backend-preview-${name.toLowerCase().replaceAll("_", "-")}`,
                version,
              },
            },
          }))
        : []
    );
    verifyPreviewRouting(role, service, target);
  }
  expect(versionFromAppliedCandidate(snapshot(target), target)).toBe(
    target.databaseVersion
  );
  const rotated = {
    ...target,
    dotyposVersions: { ...dotyposVersions, DOTYPOS_REFRESH_TOKEN: "20" },
  };
  expect(previewRevision("api", rotated)).not.toBe(
    previewRevision("api", target)
  );
  expect(() => versionFromAppliedCandidate(snapshot(target), rotated)).toThrow(
    "different backend candidate"
  );
});

test("binds the complete account deletion configuration only to the preview API", () => {
  const cloudinaryVersions = {
    NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "21",
    CLOUDINARY_API_KEY: "22",
    CLOUDINARY_API_SECRET: "23",
  };
  const target = { ...a, cloudinaryVersions, sealedStateKeysVersion: "24" };
  const expectedVersions = {
    CHECKOUT_PAY_STATE_KEYS: "24",
    ...cloudinaryVersions,
  };
  const valid = Schema.is(PreviewCandidate);
  expect(valid(target)).toBe(true);
  expect(
    valid({ ...a, cloudinaryVersions: { CLOUDINARY_API_KEY: "22" } })
  ).toBe(false);
  for (const role of previewRoles) {
    const service = readback(role, target);
    const bindings = service.template?.containers[0]?.env?.filter(({ name }) =>
      Object.hasOwn(expectedVersions, name)
    );
    expect(bindings).toEqual(
      role === "api"
        ? Object.entries(expectedVersions).map(([name, version]) => ({
            name,
            valueSource: {
              secretKeyRef: {
                secret: `workspace-backend-preview-${name.toLowerCase().replaceAll("_", "-")}`,
                version,
              },
            },
          }))
        : []
    );
    verifyPreviewRouting(role, service, target);
  }
  expect(() => versionFromAppliedCandidate(snapshot(a), target)).toThrow(
    "different backend candidate"
  );
});

test("pins the preview accounting key on the API and changes revision on rotation", () => {
  const target = {
    ...a,
    accountingSnapshotKey: { keyId: "PASS_TEST", version: "23" },
  };
  for (const role of previewRoles) {
    const service = readback(role, target);
    const bindings = service.template?.containers[0]?.env?.filter(({ name }) =>
      name.startsWith("ACCOUNTING_DOCUMENT_SNAPSHOT_")
    );
    expect(bindings).toEqual(
      role === "api"
        ? [
            {
              name: "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PASS_TEST",
              valueSource: {
                secretKeyRef: {
                  secret:
                    "workspace-backend-preview-accounting-snapshot-key-pass-test",
                  version: "23",
                },
              },
            },
            {
              name: "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
              value: "PASS_TEST",
            },
          ]
        : []
    );
    verifyPreviewRouting(role, service, target);
  }
  expect(versionFromAppliedCandidate(snapshot(target), target)).toBe(
    target.databaseVersion
  );
  expect(
    previewRevision("api", {
      ...target,
      accountingSnapshotKey: { keyId: "PASS_TEST", version: "24" },
    })
  ).not.toBe(previewRevision("api", target));
});

test("allows preview API revisions to scale while keeping workers and seed revisions capped", () => {
  for (const role of previewRoles) {
    const maxInstanceCount = role === "api" ? 3 : 1;
    const service = previewServiceProps(role, b);
    expect(service.scaling.maxInstanceCount).toBe(maxInstanceCount);
    expect(service.template.scaling.maxInstanceCount).toBe(maxInstanceCount);
    expect(previewServiceProps(role).template.scaling.maxInstanceCount).toBe(1);
  }
});

test("updates the branch tag from A to B without moving untagged traffic", () => {
  expect(previewTrafficTag("api", a)).toBe(previewTrafficTag("api", b));
  expect(previewWorkerTag(a)).not.toBe(previewWorkerTag(b));
  for (const role of previewRoles) {
    const service = previewServiceProps(role, b);
    expect(service.invokerIamDisabled).toBe(false);
    expect(service.traffic).toEqual([
      expect.objectContaining({
        revision: previewSeedRevision(role),
        percent: 100,
      }),
      expect.objectContaining({
        revision: previewRevision(role, b),
        percent: 0,
      }),
    ]);
    expect(() => verifyPreviewRouting(role, readback(role, a), b)).toThrow();
    expect(() =>
      verifyPreviewRouting(role, readback(role, b), b)
    ).not.toThrow();
    expect(service.template.containers[0]?.resources).toEqual({
      limits: { memory: "1Gi" },
      cpuIdle: true,
      startupCpuBoost: true,
    });
    const [runtimeAccount] = service.template.serviceAccount.split("@");
    expect(runtimeAccount?.length).toBeLessThanOrEqual(30);
  }
  expect(
    previewServiceProps("api", b).template.containers[0]?.env
  ).toContainEqual({
    name: "IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID",
    value: "fixture-ek1",
  });
  const worker = previewServiceProps("api", b).template.containers[0]?.env.find(
    (item) => item.name === "WORKSPACE_PREVIEW_WORKER_ORIGIN"
  );
  expect(worker).toMatchObject({
    value: `https://${previewWorkerTag(b)}---workspace-tasks-preview-759037106024.europe-west1.run.app`,
  });
});

test("recovers an interrupted seed without replacing an active generation", () => {
  const seed = previewServiceProps("api");
  const services = new Map<PreviewRole, PreviewServiceReadback>([
    [
      "api",
      {
        template: seed.template,
      },
    ],
  ]);
  expect(canResumePreviewSeed(services)).toBe(true);
  services.set("api", readback("api", a));
  expect(canResumePreviewSeed(services)).toBe(false);
});

test("upgrades an interrupted legacy seed under a fresh revision", () => {
  for (const role of previewRoles) {
    const seed = previewServiceProps(role);
    const legacy = legacyPreviewSeedRevision(role);
    const services = new Map([
      [role, { template: { ...seed.template, revision: legacy } }],
    ]);
    expect(canResumePreviewSeed(services)).toBe(true);
    expect(() =>
      requireOwnedServices(services, b.pr, b.neonBranch)
    ).not.toThrow();
    expect(seed.template.revision).not.toBe(legacy);
    expect(seed.traffic[0]).toMatchObject({
      revision: seed.template.revision,
      percent: 100,
    });
  }
});

test("retries a legacy target under fresh revisions and keeps the existing seed routes", () => {
  // The generation produced for b before resource settings entered the hash.
  const oldWorkerTag = "g-49eb3ca436ec18b9";
  const prior = new Map(
    previewRoles.map((role) => {
      const service = readback(role, b);
      const oldRevision = `${previewServices[role]}-${oldWorkerTag}`;
      const seedRevision =
        role === "api"
          ? legacyPreviewSeedRevision(role)
          : previewSeedRevision(role);
      return [
        role,
        {
          ...service,
          template: {
            ...previewServiceProps(role, b).template,
            revision: oldRevision,
          },
          latestReadyRevision: oldRevision,
          trafficStatuses: service.trafficStatuses?.map((entry) => ({
            ...entry,
            revision: entry.tag ? oldRevision : seedRevision,
            tag: role !== "api" && entry.tag ? oldWorkerTag : entry.tag,
          })),
        },
      ] as const;
    })
  );
  expect(versionFromAppliedCandidate(prior, b)).toBe(b.databaseVersion);
  const target = { ...b, legacySeedRoles: legacySeedRolesFrom(prior) };
  expect(target.legacySeedRoles).toEqual(["api"]);
  for (const role of previewRoles) {
    const earlier = prior.get(role);
    const updated = readback(role, target);
    expect(updated.template?.revision).not.toBe(earlier?.template.revision);
    expect(updated.trafficStatuses?.[0]).toEqual(earlier?.trafficStatuses?.[0]);
    expect(updated.trafficStatuses?.[1]?.tag).toBe(previewTrafficTag(role, b));
    expect(updated.template?.revision).toMatch(
      new RegExp(`^${previewServices[role]}-g-[0-9a-f]{16}$`)
    );
    expect(() => verifyPreviewRouting(role, updated, target)).not.toThrow();
  }
});

test("rejects a missing tag or a worker destination from a different generation", () => {
  const api = readback("api", b);
  const trafficStatuses = api.trafficStatuses?.filter((entry) => !entry.tag);
  expect(() =>
    verifyPreviewRouting("api", { ...api, trafficStatuses }, b)
  ).toThrow();
  const wrongDestination = {
    ...b,
    workerBaseOrigin: "https://other-123.europe-west1.run.app",
  };
  const workerEnv = previewServiceProps("api", wrongDestination).template
    .containers[0]?.env;
  expect(() =>
    verifyPreviewRouting(
      "api",
      {
        ...api,
        template: {
          revision: api.template?.revision,
          containers: [{ image: b.image, env: workerEnv }],
        },
      },
      b
    )
  ).toThrow("destination");
});

test("requires the deterministic worker URL even when Cloud Run reports a hashed primary URI", () => {
  const role = "tasks-worker";
  const uri = "https://workspace-tasks-preview-abc123-ew.a.run.app";
  const service = readback(role, b);
  const hashedReadback = Schema.decodeSync(PreviewServiceReadback)({
    ...service,
    uri,
    urls: [uri, originFor(role)],
    trafficStatuses: service.trafficStatuses?.map((entry) =>
      entry.tag
        ? { ...entry, uri: taggedCloudRunOrigin(uri, entry.tag) }
        : entry
    ),
  });
  expect(resolvePreviewServiceOrigin(role, hashedReadback)).toBe(
    originFor(role)
  );
  expect(() => verifyPreviewRouting(role, hashedReadback, b)).not.toThrow();

  const otherProject = {
    ...hashedReadback,
    urls: [uri, "https://workspace-tasks-preview-123.europe-west1.run.app"],
  };
  expect(resolvePreviewServiceOrigin(role, otherProject)).toBeUndefined();
  expect(() => verifyPreviewRouting(role, otherProject, b)).toThrow();
});

test("refuses cleanup or deploy across owners and detects a changed cleanup snapshot", () => {
  const services = snapshot(a);
  requireOwnedServices(services, a.pr, a.neonBranch);
  expect(() => requireOwnedServices(services, "99", a.neonBranch)).toThrow(
    "different pilot"
  );
  expect(() => requireOwnedServices(services, a.pr, "br-other")).toThrow(
    "different pilot"
  );
  expect(previewSnapshotFence(services)).not.toBe(
    previewSnapshotFence(snapshot(b))
  );
  expect(previewStateBucket).not.toBe(
    "deskohub-workspace-sandbox-workspace-state"
  );
});

test("recovers the pinned database version only for an equivalent exact-preview retry", () => {
  const partial = snapshot(a);
  partial.set("tasks-worker", readback("tasks-worker", b));
  expect(versionFromAppliedCandidate(partial, b)).toBe(b.databaseVersion);
  expect(versionFromAppliedCandidate(snapshot(a), b)).toBeUndefined();
  expect(() =>
    versionFromAppliedCandidate(partial, {
      ...b,
      image: `${previewImageRepository}@sha256:${"f".repeat(64)}`,
    })
  ).toThrow("different backend candidate");
});

test("binds preview auth to the API revision and refuses drift on retry", () => {
  const services = snapshot(b);
  expect(versionFromAppliedCandidate(services, b)).toBe(b.databaseVersion);
  for (const change of [
    { publicOrigin: a.publicOrigin },
    { emailApiKeyVersion: "9" },
  ]) {
    const changed = { ...b, ...change };
    expect(previewRevision("api", changed)).not.toBe(previewRevision("api", b));
    expect(() => versionFromAppliedCandidate(services, changed)).toThrow(
      "different backend candidate"
    );
  }
  expect(
    readback("tasks-worker", b).template?.containers[0]?.env?.some(
      ({ name }) =>
        name === "WORKSPACE_PUBLIC_ORIGIN" || name === "EMAIL_API_KEY"
    )
  ).toBe(false);
});

const cacheTarget = {
  ...b,
  cacheInvalidation: {
    bypassVersion: "11",
    invokerEmail: sandboxServiceAccount("preview-tasks", previewProject),
  },
};

test("cache callbacks follow the approved immutable frontend on the tasks worker only", () => {
  const services = snapshot(cacheTarget);
  for (const [role, service] of services) {
    const env = service.template?.containers[0]?.env;
    const origin = env?.find(
      ({ name }) => name === "WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN"
    );
    const bypass = env?.find(
      ({ name }) => name === "VERCEL_AUTOMATION_BYPASS_SECRET"
    );
    if (role === "tasks-worker") {
      expect(origin?.value).toBe(b.publicOrigin);
      expect(origin?.value).toBe(
        previewFrontendOrigin(new URL(b.publicOrigin).hostname)
      );
      expect(bypass?.valueSource?.secretKeyRef.version).toBe("11");
    } else {
      expect(origin).toBeUndefined();
      expect(bypass).toBeUndefined();
    }
    expect(() =>
      verifyPreviewRouting(role, service, cacheTarget)
    ).not.toThrow();
  }
  expect(versionFromAppliedCandidate(services, cacheTarget)).toBe(
    b.databaseVersion
  );
});

test.each([
  { publicOrigin: a.publicOrigin },
  {
    cacheInvalidation: {
      ...cacheTarget.cacheInvalidation,
      bypassVersion: "12",
    },
  },
  {
    cacheInvalidation: {
      ...cacheTarget.cacheInvalidation,
      invokerEmail: sandboxServiceAccount("other", previewProject),
    },
  },
])(
  "rejects cache routing drift on partial retry and deployment readback %j",
  (change) => {
    const worker = readback("tasks-worker", cacheTarget);
    const stale = readback("tasks-worker", { ...cacheTarget, ...change });
    const drift = { ...worker, template: stale.template };
    expect(() =>
      versionFromAppliedCandidate(
        new Map([["tasks-worker", drift]]),
        cacheTarget
      )
    ).toThrow("different backend candidate");
    expect(() =>
      verifyPreviewRouting("tasks-worker", drift, cacheTarget)
    ).toThrow("destination");
  }
);

test("an API retry rejects a changed cache invoker", () => {
  const api = readback("api", cacheTarget);
  const target = {
    ...cacheTarget,
    cacheInvalidation: {
      ...cacheTarget.cacheInvalidation,
      invokerEmail: sandboxServiceAccount("other", previewProject),
    },
  };
  expect(() =>
    versionFromAppliedCandidate(new Map([["api", api]]), target)
  ).toThrow("different backend candidate");
});

test("preview cache configuration requires both settings and a sandbox invoker", () => {
  const { bypassVersion, invokerEmail } = cacheTarget.cacheInvalidation;
  const valid = Schema.is(PreviewCandidate);
  expect(valid(cacheTarget)).toBe(true);
  for (const cacheInvalidation of [
    { bypassVersion },
    { invokerEmail },
    {
      bypassVersion,
      invokerEmail: sandboxServiceAccount("other", "other-project"),
    },
  ]) {
    expect(valid({ ...b, cacheInvalidation })).toBe(false);
  }
});

for (const role of previewRoles) {
  test(`${role} pins the approved database version and rejects drift on retry and readback`, () => {
    const service = readback(role, b);
    const env = service.template?.containers[0]?.env ?? [];
    const database = env.find((item) => item.name === "DATABASE_URL");
    expect(database?.valueSource?.secretKeyRef).toEqual({
      secret: previewDatabaseSecret,
      version: b.databaseVersion,
    });
    expect(previewServiceProps(role).template.containers[0]?.env).toEqual([]);
    if (role !== "api") {
      expect(env.some(({ name }) => name === "BETTER_AUTH_SECRETS")).toBe(
        false
      );
    }
    for (const name of [
      "WORKSPACE_PREVIEW_DATABASE_VERSION",
      "WORKSPACE_PREVIEW_DATABASE_ENDPOINT",
    ]) {
      const settings = env.map((item) =>
        item.name === name ? { name, value: "stale" } : item
      );
      const drift = {
        ...service,
        template: {
          ...service.template,
          containers: [{ image: b.image, env: settings }],
        },
      };
      expect(() => verifyPreviewRouting(role, drift, b)).toThrow("database");
    }
    const withoutDatabase = env.filter((item) => item.name !== "DATABASE_URL");
    const wrongVersion = {
      name: "DATABASE_URL",
      valueSource: {
        secretKeyRef: {
          secret: previewDatabaseSecret,
          version: a.databaseVersion,
        },
      },
    };
    for (const settings of [
      withoutDatabase,
      [...withoutDatabase, wrongVersion],
    ]) {
      const drift = {
        ...service,
        template: {
          ...service.template,
          containers: [{ image: b.image, env: settings }],
        },
      };
      expect(() =>
        versionFromAppliedCandidate(new Map([[role, drift]]), b)
      ).toThrow("different backend candidate");
      expect(() => verifyPreviewRouting(role, drift, b)).toThrow("database");
    }
  });
}

const workerInvokers = {
  tasks: cacheTarget.cacheInvalidation.invokerEmail,
  scheduler: sandboxServiceAccount("preview-scheduler", previewProject),
};

test("manual workers require distinct sandbox invokers and a consistent cache sender", () => {
  const valid = Schema.is(PreviewCandidate);
  expect(valid({ ...cacheTarget, workerInvokers })).toBe(true);
  for (const invalid of [
    { tasks: workerInvokers.tasks },
    { scheduler: workerInvokers.scheduler },
    { ...workerInvokers, scheduler: workerInvokers.tasks },
    {
      ...workerInvokers,
      scheduler: sandboxServiceAccount(
        "workspace-preview-worker",
        previewProject
      ),
    },
    {
      ...workerInvokers,
      scheduler: sandboxServiceAccount(
        "workspace-preview-api-runtime",
        previewProject
      ),
    },
    {
      ...workerInvokers,
      tasks: sandboxServiceAccount("preview-tasks", "other-project"),
    },
    {
      ...workerInvokers,
      scheduler: sandboxServiceAccount("preview-scheduler", "other-project"),
    },
    {
      ...workerInvokers,
      tasks: sandboxServiceAccount("other-tasks", previewProject),
    },
  ]) {
    expect(valid({ ...cacheTarget, workerInvokers: invalid })).toBe(false);
    expect(
      Schema.is(PreviewTarget)({ ...cacheTarget, workerInvokers: invalid })
    ).toBe(false);
  }
});

test("manual workers use private service audiences independently of cache delivery", () => {
  const target = { ...b, workerInvokers };
  expect(previewWorkerTag(target)).not.toBe(previewWorkerTag(b));
  for (const role of previewRoles) {
    const service = readback(role, target);
    const env = new Map(
      service.template?.containers[0]?.env?.map(({ name, value }) => [
        name,
        value,
      ])
    );
    expect(env.get("WORKSPACE_TASKS_AUDIENCE")).toBe(originFor("tasks-worker"));
    expect(env.get("WORKSPACE_TASKS_INVOKER_EMAIL")).toBe(workerInvokers.tasks);
    expect(env.get("WORKSPACE_SCHEDULER_AUDIENCE")).toBe(
      role === "scheduler-worker" ? originFor(role) : undefined
    );
    expect(env.get("WORKSPACE_SCHEDULER_INVOKER_EMAIL")).toBe(
      role === "scheduler-worker" ? workerInvokers.scheduler : undefined
    );
    expect(env.has("VERCEL_AUTOMATION_BYPASS_SECRET")).toBe(false);
    expect(() => verifyPreviewRouting(role, service, target)).not.toThrow();
  }
  expect(versionFromAppliedCandidate(snapshot(target), target)).toBe(
    b.databaseVersion
  );
});

test("readback and partial retries reject scheduler identity or audience drift", () => {
  const target = { ...cacheTarget, workerInvokers };
  const worker = readback("scheduler-worker", target);
  for (const name of [
    "WORKSPACE_SCHEDULER_AUDIENCE",
    "WORKSPACE_SCHEDULER_INVOKER_EMAIL",
  ]) {
    const env = worker.template?.containers[0]?.env?.map((item) =>
      item.name === name ? { name, value: "wrong" } : item
    );
    const drift = {
      ...worker,
      template: {
        ...worker.template,
        containers: [{ image: target.image, env }],
      },
    };
    expect(() =>
      versionFromAppliedCandidate(
        new Map([["scheduler-worker", drift]]),
        target
      )
    ).toThrow("different backend candidate");
    expect(() =>
      verifyPreviewRouting("scheduler-worker", drift, target)
    ).toThrow("destination");
  }
});

test("private preview services must admit the configured worker identity for their own role", () => {
  for (const [role, email, other] of [
    ["tasks-worker", workerInvokers.tasks, workerInvokers.scheduler],
    ["scheduler-worker", workerInvokers.scheduler, workerInvokers.tasks],
  ] as const) {
    const binding = {
      role: "roles/run.invoker",
      members: [`serviceAccount:${email}`],
    };
    expect(() =>
      requirePreviewInvokerPolicy(role, { bindings: [binding] }, workerInvokers)
    ).not.toThrow();
    for (const bindings of [
      [],
      [{ ...binding, role: "roles/run.viewer" }],
      [{ ...binding, members: [`serviceAccount:${other}`] }],
      [{ ...binding, condition: { expression: "false" } }],
    ]) {
      expect(() =>
        requirePreviewInvokerPolicy(role, { bindings }, workerInvokers)
      ).toThrow("preview invoker");
    }
    expect(() => requirePreviewInvokerPolicy(role, {})).not.toThrow();
  }
  for (const role of previewRoles) {
    expect(() =>
      requirePreviewInvokerPolicy(role, {
        bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }],
      })
    ).toThrow("public IAM");
  }
});

test("only cache-only deployments manage the tasks worker grant", () => {
  expect(stackManagedTasksInvoker(cacheTarget)).toBe(workerInvokers.tasks);
  for (const target of [
    a,
    { ...a, workerInvokers },
    { ...cacheTarget, workerInvokers },
  ]) {
    expect(stackManagedTasksInvoker(target)).toBeUndefined();
  }
});

test("operator and stack grants stay separate across intervening deployments", () => {
  const policy = {
    bindings: [
      {
        role: "roles/run.invoker",
        members: [`serviceAccount:${workerInvokers.tasks}`],
      },
    ],
  };
  const combined = { ...cacheTarget, workerInvokers };
  const different = {
    ...cacheTarget,
    cacheInvalidation: {
      ...cacheTarget.cacheInvalidation,
      invokerEmail: sandboxServiceAccount("separate-tasks", previewProject),
    },
  };
  expect(() =>
    requireTaskInvokerOwnership(snapshot(cacheTarget), combined, policy)
  ).toThrow("ownership");
  expect(() =>
    requireTaskInvokerOwnership(snapshot(combined), cacheTarget, policy)
  ).toThrow("ownership");
  for (const previous of [a, different]) {
    expect(() =>
      requireTaskInvokerOwnership(snapshot(previous), cacheTarget, policy)
    ).toThrow("adopt");
    expect(() =>
      requireTaskInvokerOwnership(snapshot(previous), cacheTarget, {})
    ).not.toThrow();
  }
  expect(() =>
    requireTaskInvokerOwnership(snapshot(cacheTarget), cacheTarget, policy)
  ).not.toThrow();
  expect(() =>
    requireTaskInvokerOwnership(
      snapshot(combined),
      { ...b, workerInvokers },
      policy
    )
  ).not.toThrow();
  expect(() =>
    requireTaskInvokerOwnership(snapshot(different), combined, policy)
  ).not.toThrow();
});

test("readback rejects missing and unexpected operator ownership labels", () => {
  for (const target of [cacheTarget, { ...cacheTarget, workerInvokers }]) {
    const service = readback("tasks-worker", target);
    const labels = { ...service.labels };
    if (target.workerInvokers) delete labels[previewInvokerOwnerLabel];
    else labels[previewInvokerOwnerLabel] = "operator";
    expect(() =>
      verifyPreviewRouting("tasks-worker", { ...service, labels }, target)
    ).toThrow("converge");
  }
});

test("retries cannot silently drop worker identities or leave scheduler settings on the API", () => {
  const target = { ...b, workerInvokers };
  for (const [role, service] of snapshot(target)) {
    expect(() =>
      versionFromAppliedCandidate(new Map([[role, service]]), b)
    ).toThrow("different backend candidate");
  }
  const api = readback("api", target);
  const env = [
    ...(api.template?.containers[0]?.env ?? []),
    {
      name: "WORKSPACE_SCHEDULER_AUDIENCE",
      value: originFor("scheduler-worker"),
    },
  ];
  const drift = {
    ...api,
    template: { ...api.template, containers: [{ image: target.image, env }] },
  };
  expect(() => verifyPreviewRouting("api", drift, target)).toThrow(
    "destination"
  );
});

const googleCalendarVersions = {
  GOOGLE_CALENDAR_PRIVATE_KEY: "21",
  GOOGLE_CALENDAR_SALES_ID: "22",
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: "23",
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "24",
};
const providerTarget: PreviewTarget = {
  ...b,
  dotyposVersions,
  workerInvokers,
  workerProviders: { googleCalendarVersions },
};
const secret = (name: string, secretId: string, version: string) => ({
  name,
  valueSource: { secretKeyRef: { secret: secretId, version } },
});
const secretName = (name: string) =>
  `workspace-backend-preview-${name.toLowerCase().replaceAll("_", "-")}`;
const providerBindings = (service: PreviewServiceReadback) =>
  service.template?.containers[0]?.env?.filter(
    ({ name }) =>
      name === "BETTER_AUTH_SECRETS" ||
      name === "WORKSPACE_PUBLIC_ORIGIN" ||
      name.startsWith("DOTYPOS_") ||
      name.startsWith("GOOGLE_CALENDAR_")
  );
const withEnvironment = (
  service: PreviewServiceReadback,
  change: (
    env: NonNullable<
      NonNullable<
        PreviewServiceReadback["template"]
      >["containers"][number]["env"]
    >
  ) => NonNullable<
    NonNullable<PreviewServiceReadback["template"]>["containers"][number]["env"]
  >
): PreviewServiceReadback => ({
  ...service,
  template: {
    ...service.template,
    containers: [
      {
        image: providerTarget.image,
        env: change(service.template?.containers[0]?.env ?? []),
      },
    ],
  },
});

test("worker providers require an explicit complete opt-in with paired invokers and pinned Dotypos", () => {
  for (const schema of [PreviewCandidate, PreviewTarget]) {
    const valid = Schema.is(schema);
    expect(valid(providerTarget)).toBe(true);
    const { workerInvokers: _invokers, ...withoutInvokers } = providerTarget;
    const { dotyposVersions: _dotypos, ...withoutDotypos } = providerTarget;
    for (const invalid of [
      withoutInvokers,
      withoutDotypos,
      { ...withoutInvokers, cacheInvalidation: cacheTarget.cacheInvalidation },
      {
        ...providerTarget,
        workerProviders: {
          googleCalendarVersions: { GOOGLE_CALENDAR_PRIVATE_KEY: "21" },
        },
      },
      {
        ...providerTarget,
        workerProviders: {
          googleCalendarVersions: {
            ...googleCalendarVersions,
            GOOGLE_CALENDAR_SALES_ID: "latest",
          },
        },
      },
      { ...providerTarget, workerProviders: {} },
    ]) {
      expect(valid(invalid)).toBe(false);
    }
  }
});

test("existing API-only, cache and manual worker pilots keep providers off the workers", () => {
  for (const target of [
    { ...b, dotyposVersions },
    { ...cacheTarget, dotyposVersions },
    { ...b, dotyposVersions, workerInvokers },
  ]) {
    for (const role of ["tasks-worker", "scheduler-worker"] as const) {
      const service = readback(role, target);
      expect(providerBindings(service)).toEqual([]);
      verifyPreviewRouting(role, service, target);
    }
    expect(
      providerBindings(readback("api", target))?.some(({ name }) =>
        name.startsWith("GOOGLE_CALENDAR_")
      )
    ).toBe(false);
  }
  expect(previewWorkerTag(providerTarget)).not.toBe(
    previewWorkerTag({ ...b, dotyposVersions, workerInvokers })
  );
});

test("worker providers pin signing, public origin, Dotypos and dedicated calendar versions on workers only", () => {
  for (const role of previewRoles) {
    const service = readback(role, providerTarget);
    const bindings = providerBindings(service) ?? [];
    const calendar = bindings.filter(({ name }) =>
      name.startsWith("GOOGLE_CALENDAR_")
    );
    if (role === "api") {
      expect(calendar).toEqual([]);
    } else {
      expect(bindings).toEqual([
        { name: "WORKSPACE_PUBLIC_ORIGIN", value: providerTarget.publicOrigin },
        secret(
          "BETTER_AUTH_SECRETS",
          "workspace-backend-preview-signing",
          providerTarget.signingVersion
        ),
        ...Object.entries(dotyposVersions).map(([name, version]) =>
          secret(name, secretName(name), version)
        ),
        ...Object.entries(googleCalendarVersions).map(([name, version]) =>
          secret(name, secretName(name), version)
        ),
      ]);
    }
    verifyPreviewRouting(role, service, providerTarget);
  }
  expect(
    versionFromAppliedCandidate(snapshot(providerTarget), providerTarget)
  ).toBe(providerTarget.databaseVersion);
});

test("worker provider retries and readback reject version, origin and role drift", () => {
  const rotated = {
    ...providerTarget,
    workerProviders: {
      googleCalendarVersions: {
        ...googleCalendarVersions,
        GOOGLE_CALENDAR_PRIVATE_KEY: "25",
      },
    },
  };
  const { workerProviders: _providers, ...dropped } = providerTarget;
  for (const role of ["tasks-worker", "scheduler-worker"] as const) {
    const applied = new Map([[role, readback(role, providerTarget)]]);
    for (const retry of [rotated, dropped]) {
      expect(() => versionFromAppliedCandidate(applied, retry)).toThrow(
        "different backend candidate"
      );
    }
    expect(() =>
      versionFromAppliedCandidate(
        new Map([[role, readback(role, dropped)]]),
        providerTarget
      )
    ).toThrow("different backend candidate");
    const service = readback(role, providerTarget);
    for (const drift of [
      withEnvironment(service, (env) =>
        env.filter(({ name }) => name !== "GOOGLE_CALENDAR_SALES_ID")
      ),
      withEnvironment(service, (env) =>
        env.map((item) =>
          item.name === "DOTYPOS_REFRESH_TOKEN"
            ? secret(item.name, secretName(item.name), "99")
            : item
        )
      ),
      withEnvironment(service, (env) =>
        env.map((item) =>
          item.name === "WORKSPACE_PUBLIC_ORIGIN"
            ? { name: item.name, value: a.publicOrigin }
            : item
        )
      ),
    ]) {
      expect(() => verifyPreviewRouting(role, drift, providerTarget)).toThrow(
        "destination"
      );
    }
  }
  const api = withEnvironment(readback("api", providerTarget), (env) => [
    ...env,
    secret(
      "GOOGLE_CALENDAR_PRIVATE_KEY",
      secretName("GOOGLE_CALENDAR_PRIVATE_KEY"),
      "21"
    ),
  ]);
  expect(() => verifyPreviewRouting("api", api, providerTarget)).toThrow(
    "destination"
  );
});

const automationTarget: PreviewTarget = {
  ...providerTarget,
  automationQueue: previewAutomationQueues.manual,
};
const automationQueueOf = (service: PreviewServiceReadback) =>
  service.template?.containers[0]?.env?.find(
    ({ name }) => name === "WORKSPACE_AUTOMATION_TASKS_QUEUE_ID"
  )?.value;

test("the manual automation queue requires the complete worker provider opt-in", () => {
  for (const schema of [PreviewCandidate, PreviewTarget]) {
    const valid = Schema.is(schema);
    expect(valid(automationTarget)).toBe(true);
    const { workerProviders: _providers, ...withoutProviders } =
      automationTarget;
    for (const invalid of [
      withoutProviders,
      { ...b, automationQueue: previewAutomationQueues.manual },
      { ...cacheTarget, automationQueue: previewAutomationQueues.manual },
      { ...automationTarget, automationQueue: previewAutomationQueues.nightly },
      {
        ...automationTarget,
        automationQueue: "workspace-email-automation-unit",
      },
    ]) {
      expect(valid(invalid)).toBe(false);
    }
  }
});

test("only manual workers that opt in name the dedicated automation queue", () => {
  for (const target of [
    a,
    cacheTarget,
    { ...b, dotyposVersions, workerInvokers },
    providerTarget,
  ]) {
    for (const role of previewRoles) {
      expect(automationQueueOf(readback(role, target))).toBeUndefined();
    }
  }
  for (const role of previewRoles) {
    const service = readback(role, automationTarget);
    expect(automationQueueOf(service)).toBe(
      role === "api" ? undefined : previewAutomationQueues.manual
    );
    verifyPreviewRouting(role, service, automationTarget);
  }
  expect(previewWorkerTag(automationTarget)).not.toBe(
    previewWorkerTag(providerTarget)
  );
  expect(
    versionFromAppliedCandidate(snapshot(automationTarget), automationTarget)
  ).toBe(automationTarget.databaseVersion);
});

test("automation queue retries and readback reject a missing, nightly or API queue", () => {
  for (const role of ["tasks-worker", "scheduler-worker"] as const) {
    expect(() =>
      versionFromAppliedCandidate(
        new Map([[role, readback(role, providerTarget)]]),
        automationTarget
      )
    ).toThrow("different backend candidate");
    expect(() =>
      versionFromAppliedCandidate(
        new Map([[role, readback(role, automationTarget)]]),
        providerTarget
      )
    ).toThrow("different backend candidate");
    const service = readback(role, automationTarget);
    for (const drift of [
      withEnvironment(service, (env) =>
        env.filter(({ name }) => name !== "WORKSPACE_AUTOMATION_TASKS_QUEUE_ID")
      ),
      withEnvironment(service, (env) =>
        env.map((item) =>
          item.name === "WORKSPACE_AUTOMATION_TASKS_QUEUE_ID"
            ? { name: item.name, value: previewAutomationQueues.nightly }
            : item
        )
      ),
    ]) {
      expect(() => verifyPreviewRouting(role, drift, automationTarget)).toThrow(
        "destination"
      );
    }
  }
  const api = withEnvironment(readback("api", automationTarget), (env) => [
    ...env,
    {
      name: "WORKSPACE_AUTOMATION_TASKS_QUEUE_ID",
      value: previewAutomationQueues.manual,
    },
  ]);
  expect(() => verifyPreviewRouting("api", api, automationTarget)).toThrow(
    "destination"
  );
});

const enqueuerBinding = {
  role: "roles/cloudtasks.enqueuer",
  members: [`serviceAccount:${previewRuntimeAccounts.worker}`],
};
const enqueuerPolicy = { bindings: [enqueuerBinding] };
const [automationQueue] = previewManualQueues(automationTarget);
if (!automationQueue) throw new Error("Missing automation queue");
const runningQueue = {
  name: previewQueueName(previewAutomationQueues.manual),
  state: "RUNNING",
};
const requirePreviewAutomationQueue = (
  queue: typeof runningQueue,
  policy: Parameters<typeof requirePreviewManualQueue>[2]
) => requirePreviewManualQueue(automationQueue, queue, policy);

test("the operator-provisioned automation queue must be running, private and open to the workers", () => {
  expect(previewQueueName(previewAutomationQueues.manual)).toBe(
    `projects/${previewProject}/locations/europe-west1/queues/${previewAutomationQueues.manual}`
  );
  requirePreviewAutomationQueue(runningQueue, enqueuerPolicy);
  for (const queue of [
    { ...runningQueue, state: "PAUSED" },
    { ...runningQueue, httpTarget: { uriOverride: {} } },
    {
      ...runningQueue,
      name: runningQueue.name.replace(
        previewAutomationQueues.manual,
        previewAutomationQueues.nightly
      ),
    },
  ]) {
    expect(() => requirePreviewAutomationQueue(queue, enqueuerPolicy)).toThrow(
      "per-task HTTP targets"
    );
  }
  for (const [policy, message] of [
    [{}, "may enqueue"],
    [
      {
        bindings: [{ ...enqueuerBinding, condition: { expression: "false" } }],
      },
      "may enqueue",
    ],
    [
      {
        bindings: [
          {
            ...enqueuerBinding,
            members: [`serviceAccount:${previewRuntimeAccounts.api}`],
          },
        ],
      },
      "may enqueue",
    ],
    [
      {
        bindings: [
          {
            ...enqueuerBinding,
            members: [...enqueuerBinding.members, "allUsers"],
          },
        ],
      },
      "public IAM binding",
    ],
  ] as const) {
    expect(() => requirePreviewAutomationQueue(runningQueue, policy)).toThrow(
      message
    );
  }
});

const requirePreviewAutomationInvoker = (
  policy: Parameters<typeof requirePreviewTasksInvokerUsers>[1]
) => requirePreviewTasksInvokerUsers([automationQueue], policy);

test("manual workers must be able to sign automation tasks as the tasks invoker", () => {
  const member = `serviceAccount:${previewRuntimeAccounts.worker}`;
  requirePreviewAutomationInvoker({
    bindings: [{ role: "roles/iam.serviceAccountUser", members: [member] }],
  });
  for (const policy of [
    {},
    {
      bindings: [
        { role: "roles/iam.serviceAccountTokenCreator", members: [member] },
      ],
    },
    {
      bindings: [
        {
          role: "roles/iam.serviceAccountUser",
          members: [member],
          condition: {},
        },
      ],
    },
  ]) {
    expect(() => requirePreviewAutomationInvoker(policy)).toThrow(
      "act as the tasks invoker"
    );
  }
});

const requiresAutomationDrain = (
  services: Parameters<typeof previewQueuesToDrain>[0],
  candidate?: PreviewTarget,
  appliedVersion?: string
) => previewQueuesToDrain(services, { candidate, appliedVersion }).length > 0;

test("cleanup and queue removal require a drain even after the protected setting is cleared", () => {
  const current = snapshot(automationTarget);
  expect(requiresAutomationDrain(current)).toBe(true);
  expect(requiresAutomationDrain(current, a)).toBe(true);
  expect(requiresAutomationDrain(snapshot(a))).toBe(false);
  expect(requiresAutomationDrain(snapshot(a), b)).toBe(false);
  expect(requiresAutomationDrain(snapshot(a), automationTarget)).toBe(true);
});

test("only a retry with the same ready tasks worker can keep pending automation", () => {
  const current = snapshot(automationTarget);
  const version = automationTarget.databaseVersion;
  expect(requiresAutomationDrain(current, automationTarget, version)).toBe(
    false
  );
  current.set("tasks-worker", readback("tasks-worker", a));
  expect(requiresAutomationDrain(current, automationTarget, version)).toBe(
    true
  );
  current.delete("tasks-worker");
  expect(requiresAutomationDrain(current, automationTarget, version)).toBe(
    true
  );
});

// The API's pinned keys the workers open paid orders' sealed state and sign
// reservation links with.
const fulfillmentKeys = {
  sealedStateKeysVersion: "41",
  accountingSnapshotKey: { keyId: "PREVIEW_2026", version: "42" },
  capabilitySigningVersion: "45",
};
const paymentTarget: PreviewTarget = {
  ...providerTarget,
  ...fulfillmentKeys,
  paymentQueues: "enabled",
};
const automationPaymentTarget: PreviewTarget = {
  ...automationTarget,
  ...fulfillmentKeys,
  paymentQueues: "enabled",
};
const paymentVariables: readonly string[] = Object.values(
  previewPaymentQueues
).map(({ variable }) => variable);
const paymentQueuesOf = (service: PreviewServiceReadback) =>
  Object.fromEntries(
    (service.template?.containers[0]?.env ?? []).flatMap(({ name, value }) =>
      paymentVariables.includes(name) ? [[name, value]] : []
    )
  );
const paymentQueueIds = Object.values(previewPaymentQueues).map(
  ({ queueId }) => queueId
);

test("the manual payment queues require the complete worker provider opt-in", () => {
  for (const schema of [PreviewCandidate, PreviewTarget]) {
    const valid = Schema.is(schema);
    expect(valid(paymentTarget)).toBe(true);
    expect(valid(automationPaymentTarget)).toBe(true);
    const {
      workerProviders: _providers,
      sealedStateKeysVersion: _sealed,
      accountingSnapshotKey: _accounting,
      capabilitySigningVersion: _capability,
      ...withoutProviders
    } = paymentTarget;
    for (const invalid of [
      withoutProviders,
      { ...withoutProviders, workerProviders: { googleCalendarVersions } },
      { ...withoutProviders, ...fulfillmentKeys },
      { ...paymentTarget, sealedStateKeysVersion: undefined },
      { ...paymentTarget, accountingSnapshotKey: undefined },
      { ...paymentTarget, capabilitySigningVersion: undefined },
      { ...b, paymentQueues: "enabled" },
      { ...cacheTarget, paymentQueues: "enabled" },
      { ...b, dotyposVersions, workerInvokers, paymentQueues: "enabled" },
      { ...paymentTarget, paymentQueues: "workspace-paid-fulfillment-preview" },
      { ...paymentTarget, paymentQueues: true },
    ]) {
      expect(valid(invalid)).toBe(false);
    }
  }
});

test("every service of an opted-in generation names both dedicated payment queues", () => {
  for (const target of [a, cacheTarget, providerTarget, automationTarget]) {
    for (const role of previewRoles) {
      expect(paymentQueuesOf(readback(role, target))).toEqual({});
    }
  }
  for (const target of [paymentTarget, automationPaymentTarget]) {
    for (const role of previewRoles) {
      const service = readback(role, target);
      expect(paymentQueuesOf(service)).toEqual({
        WORKSPACE_PAID_FULFILLMENT_TASKS_QUEUE_ID:
          "workspace-paid-fulfillment-preview",
        WORKSPACE_LATE_PAYMENT_RECOVERY_TASKS_QUEUE_ID:
          "workspace-late-payment-recovery-preview",
      });
      expect(service.template?.containers[0]?.env).toEqual(
        expect.arrayContaining([
          { name: "WORKSPACE_TASKS_PROJECT_ID", value: previewProject },
          { name: "WORKSPACE_TASKS_LOCATION", value: "europe-west1" },
          {
            name: "WORKSPACE_TASKS_AUDIENCE",
            value: originFor("tasks-worker"),
          },
        ])
      );
      verifyPreviewRouting(role, service, target);
    }
  }
  expect(previewWorkerTag(paymentTarget)).not.toBe(
    previewWorkerTag(providerTarget)
  );
  expect(
    versionFromAppliedCandidate(snapshot(paymentTarget), paymentTarget)
  ).toBe(paymentTarget.databaseVersion);
});

test("workers with checkout keys and the reservation access secret get a fresh payment queue revision", () => {
  // Same target under the previous API-only key layout, and under the layout
  // where workers had checkout keys but no reservation access secret.
  expect(previewWorkerTag(paymentTarget)).not.toBe("g-4b1e6c46292a8618");
  expect(previewWorkerTag(paymentTarget)).not.toBe("g-6ac020d3ceed9240");
  for (const rotated of [
    { ...paymentTarget, sealedStateKeysVersion: "43" },
    {
      ...paymentTarget,
      accountingSnapshotKey: {
        ...fulfillmentKeys.accountingSnapshotKey,
        version: "43",
      },
    },
    { ...paymentTarget, capabilitySigningVersion: "46" },
  ]) {
    expect(previewWorkerTag(rotated)).not.toBe(previewWorkerTag(paymentTarget));
  }
});

test("payment queue retries and readback reject a missing, swapped or stray queue on any service", () => {
  for (const role of previewRoles) {
    expect(() =>
      versionFromAppliedCandidate(
        new Map([[role, readback(role, providerTarget)]]),
        paymentTarget
      )
    ).toThrow("different backend candidate");
    expect(() =>
      versionFromAppliedCandidate(
        new Map([[role, readback(role, paymentTarget)]]),
        providerTarget
      )
    ).toThrow("different backend candidate");
    const service = readback(role, paymentTarget);
    for (const variable of paymentVariables) {
      for (const drift of [
        withEnvironment(service, (env) =>
          env.filter(({ name }) => name !== variable)
        ),
        withEnvironment(service, (env) =>
          env.map((item) =>
            item.name === variable
              ? { name: item.name, value: "workspace-paid-fulfillment" }
              : item
          )
        ),
      ]) {
        expect(() => verifyPreviewRouting(role, drift, paymentTarget)).toThrow(
          "destination"
        );
      }
    }
    const stray = withEnvironment(readback(role, providerTarget), (env) => [
      ...env,
      {
        name: "WORKSPACE_PAID_FULFILLMENT_TASKS_QUEUE_ID",
        value: "workspace-paid-fulfillment-preview",
      },
    ]);
    expect(() => verifyPreviewRouting(role, stray, providerTarget)).toThrow(
      "destination"
    );
  }
});

const fulfillmentKeyBindings = (service: PreviewServiceReadback) =>
  service.template?.containers[0]?.env?.filter(
    ({ name }) =>
      name === "CHECKOUT_PAY_STATE_KEYS" || name.startsWith("ACCOUNTING_")
  );
const workerFulfillmentBindings = [
  {
    name: "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
    value: "PREVIEW_2026",
  },
  secret(
    "CHECKOUT_PAY_STATE_KEYS",
    "workspace-backend-preview-checkout-pay-state-keys",
    "41"
  ),
  secret(
    "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_2026",
    "workspace-backend-preview-accounting-snapshot-key-preview-2026",
    "42"
  ),
];

test("payment queue workers bind the API's pinned sealed-state and accounting snapshot keys", () => {
  for (const target of [paymentTarget, automationPaymentTarget]) {
    const api = fulfillmentKeyBindings(readback("api", target));
    for (const role of ["tasks-worker", "scheduler-worker"] as const) {
      const worker = fulfillmentKeyBindings(readback(role, target));
      expect(worker).toEqual(workerFulfillmentBindings);
      // The same secret versions the API seals with at checkout.
      expect(worker).toEqual(expect.arrayContaining(api ?? []));
    }
    expect(api).toHaveLength(3);
  }
  // The keys alone keep them on the API, and off the workers.
  for (const target of [
    { ...a, ...fulfillmentKeys },
    { ...providerTarget, ...fulfillmentKeys },
    { ...automationTarget, ...fulfillmentKeys },
  ]) {
    expect(fulfillmentKeyBindings(readback("api", target))).toHaveLength(3);
    for (const role of ["tasks-worker", "scheduler-worker"] as const) {
      expect(fulfillmentKeyBindings(readback(role, target))).toEqual([]);
      verifyPreviewRouting(role, readback(role, target), target);
    }
  }
});

test("payment queue retries and readback reject a missing, drifted or stray worker fulfillment key", () => {
  const keyed = { ...providerTarget, ...fulfillmentKeys };
  for (const role of ["tasks-worker", "scheduler-worker"] as const) {
    const service = readback(role, paymentTarget);
    verifyPreviewRouting(role, service, paymentTarget);
    const drifts = [
      ...workerFulfillmentBindings.map(({ name: removed }) =>
        withEnvironment(service, (env) =>
          env.filter(({ name }) => name !== removed)
        )
      ),
      withEnvironment(service, (env) =>
        env.map((item) =>
          item.name === "CHECKOUT_PAY_STATE_KEYS"
            ? secret(item.name, "workspace-checkout-pay-state-keys", "41")
            : item
        )
      ),
      withEnvironment(service, (env) =>
        env.map((item) =>
          item.name === "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_2026"
            ? secret(
                item.name,
                "workspace-backend-preview-accounting-snapshot-key-preview-2026",
                "43"
              )
            : item
        )
      ),
      withEnvironment(service, (env) =>
        env.map((item) =>
          item.name === "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID"
            ? { name: item.name, value: "PASS_TEST" }
            : item
        )
      ),
      withEnvironment(service, (env) => [
        ...env,
        secret(
          "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PASS_TEST",
          "workspace-backend-preview-accounting-snapshot-key-pass-test",
          "44"
        ),
      ]),
    ];
    for (const drift of drifts) {
      expect(() => verifyPreviewRouting(role, drift, paymentTarget)).toThrow(
        "destination"
      );
      expect(() =>
        versionFromAppliedCandidate(new Map([[role, drift]]), paymentTarget)
      ).toThrow("different backend candidate");
    }
    // A worker without the opt-in carries none of them.
    for (const stray of workerFulfillmentBindings) {
      const service = withEnvironment(readback(role, keyed), (env) => [
        ...env,
        stray,
      ]);
      expect(() => verifyPreviewRouting(role, service, keyed)).toThrow(
        "destination"
      );
    }
    // An older payment queue worker without the keys is a different candidate.
    const older = withEnvironment(service, (env) =>
      env.filter(
        ({ name }) =>
          !workerFulfillmentBindings.some((binding) => binding.name === name)
      )
    );
    expect(() =>
      versionFromAppliedCandidate(new Map([[role, older]]), paymentTarget)
    ).toThrow("different backend candidate");
  }
});

const reservationAccessBinding = (service: PreviewServiceReadback) =>
  service.template?.containers[0]?.env?.filter(
    ({ name }) => name === "RESERVATION_ACCESS_TOKEN_SECRET"
  );
const pinnedReservationAccess = secret(
  "RESERVATION_ACCESS_TOKEN_SECRET",
  "workspace-backend-preview-reservation-access",
  "45"
);

test("payment queue workers bind the API's pinned reservation access secret", () => {
  for (const target of [paymentTarget, automationPaymentTarget]) {
    for (const role of previewRoles) {
      // The workers sign the access, invoice and invitation links the API opens.
      expect(reservationAccessBinding(readback(role, target))).toEqual([
        pinnedReservationAccess,
      ]);
    }
  }
  // Without the payment queue opt-in only the API signs and opens them.
  for (const target of [
    { ...a, capabilitySigningVersion: "45" },
    { ...providerTarget, capabilitySigningVersion: "45" },
    { ...automationTarget, ...fulfillmentKeys },
  ]) {
    expect(reservationAccessBinding(readback("api", target))).toEqual([
      pinnedReservationAccess,
    ]);
    for (const role of ["tasks-worker", "scheduler-worker"] as const) {
      expect(reservationAccessBinding(readback(role, target))).toEqual([]);
      verifyPreviewRouting(role, readback(role, target), target);
    }
  }
  for (const role of previewRoles) {
    expect(reservationAccessBinding(readback(role, a))).toEqual([]);
  }
});

test("retries and readback reject a missing, drifted or stray reservation access secret", () => {
  const withoutOptIn = { ...providerTarget, capabilitySigningVersion: "45" };
  const drifted = (service: PreviewServiceReadback) => [
    withEnvironment(service, (env) =>
      env.filter(({ name }) => name !== "RESERVATION_ACCESS_TOKEN_SECRET")
    ),
    withEnvironment(service, (env) =>
      env.map((item) =>
        item.name === "RESERVATION_ACCESS_TOKEN_SECRET"
          ? secret(item.name, "workspace-reservation-access-token-secret", "45")
          : item
      )
    ),
    withEnvironment(service, (env) =>
      env.map((item) =>
        item.name === "RESERVATION_ACCESS_TOKEN_SECRET"
          ? secret(
              item.name,
              "workspace-backend-preview-reservation-access",
              "46"
            )
          : item
      )
    ),
  ];
  for (const [role, target] of [
    ...previewRoles.map((role) => [role, paymentTarget] as const),
    ["api", withoutOptIn] as const,
  ]) {
    const service = readback(role, target);
    verifyPreviewRouting(role, service, target);
    for (const drift of drifted(service)) {
      expect(() => verifyPreviewRouting(role, drift, target)).toThrow(
        "destination"
      );
      expect(() =>
        versionFromAppliedCandidate(new Map([[role, drift]]), target)
      ).toThrow("different backend candidate");
    }
  }
  for (const role of previewRoles) {
    for (const target of [a, withoutOptIn]) {
      if (role === "api" && target === withoutOptIn) continue;
      const stray = withEnvironment(readback(role, target), (env) => [
        ...env,
        pinnedReservationAccess,
      ]);
      expect(() => verifyPreviewRouting(role, stray, target)).toThrow(
        "destination"
      );
      expect(() =>
        versionFromAppliedCandidate(new Map([[role, stray]]), target)
      ).toThrow("different backend candidate");
    }
  }
});

test.each(previewRoles)(
  "manual %s retries and readback reject stray Fio settings",
  (role) => {
    for (const setting of [
      secret("FIO_RECEIVING_ACCOUNTS", "synthetic-unexpected-accounts", "1"),
    ]) {
      const drift = withEnvironment(readback(role, paymentTarget), (env) => [
        ...env,
        setting,
      ]);
      expect(() => verifyPreviewRouting(role, drift, paymentTarget)).toThrow(
        "destination"
      );
      expect(() =>
        versionFromAppliedCandidate(new Map([[role, drift]]), paymentTarget)
      ).toThrow("different backend candidate");
    }
  }
);

test("both payment queues must be running, private and open to the API and workers", () => {
  const queues = previewManualQueues(paymentTarget);
  expect(queues.map(({ queueId }) => queueId)).toEqual(paymentQueueIds);
  expect(
    previewManualQueues(automationPaymentTarget).map(({ queueId }) => queueId)
  ).toEqual([previewAutomationQueues.manual, ...paymentQueueIds]);
  const bothRuntimes = {
    bindings: [
      {
        role: "roles/cloudtasks.enqueuer",
        members: [
          `serviceAccount:${previewRuntimeAccounts.api}`,
          `serviceAccount:${previewRuntimeAccounts.worker}`,
        ],
      },
    ],
  };
  for (const queue of queues) {
    const running = { name: previewQueueName(queue.queueId), state: "RUNNING" };
    requirePreviewManualQueue(queue, running, bothRuntimes);
    for (const other of queues.filter((item) => item !== queue)) {
      expect(() =>
        requirePreviewManualQueue(
          queue,
          { ...running, name: previewQueueName(other.queueId) },
          bothRuntimes
        )
      ).toThrow("per-task HTTP targets");
    }
    expect(() =>
      requirePreviewManualQueue(
        queue,
        { ...running, httpTarget: {} },
        bothRuntimes
      )
    ).toThrow("per-task HTTP targets");
    expect(() =>
      requirePreviewManualQueue(queue, running, enqueuerPolicy)
    ).toThrow("may enqueue");
  }
  const serviceAccountUser = (accounts: readonly string[]) => ({
    bindings: [
      {
        role: "roles/iam.serviceAccountUser",
        members: accounts.map((email) => `serviceAccount:${email}`),
      },
    ],
  });
  requirePreviewTasksInvokerUsers(
    queues,
    serviceAccountUser([
      previewRuntimeAccounts.api,
      previewRuntimeAccounts.worker,
    ])
  );
  expect(() =>
    requirePreviewTasksInvokerUsers(
      queues,
      serviceAccountUser([previewRuntimeAccounts.worker])
    )
  ).toThrow("act as the tasks invoker");
});

test("cleanup and rollback drain payment queues after only the API updated", () => {
  const partial = snapshot(providerTarget);
  partial.set("api", readback("api", paymentTarget));
  expect(previewQueuesToDrain(partial)).toEqual(paymentQueueIds);
  expect(
    previewQueuesToDrain(partial, {
      candidate: providerTarget,
      appliedVersion: providerTarget.databaseVersion,
    })
  ).toEqual(paymentQueueIds);
});

test("payment queues drain before a new tasks worker generation or cleanup, even after the setting is cleared", () => {
  const current = snapshot(paymentTarget);
  const version = paymentTarget.databaseVersion;
  expect(previewQueuesToDrain(current)).toEqual(paymentQueueIds);
  expect(
    previewQueuesToDrain(current, {
      candidate: providerTarget,
      appliedVersion: version,
    })
  ).toEqual(paymentQueueIds);
  expect(
    previewQueuesToDrain(current, {
      candidate: paymentTarget,
      appliedVersion: version,
    })
  ).toEqual([]);
  expect(previewQueuesToDrain(current, { candidate: paymentTarget })).toEqual(
    paymentQueueIds
  );
  expect(
    previewQueuesToDrain(snapshot(a), {
      candidate: paymentTarget,
      appliedVersion: version,
    })
  ).toEqual(paymentQueueIds);
  expect(previewQueuesToDrain(snapshot(providerTarget))).toEqual([]);
  expect(previewQueuesToDrain(snapshot(automationPaymentTarget))).toEqual([
    previewAutomationQueues.manual,
    ...paymentQueueIds,
  ]);
  expect(
    previewQueuesToDrain(snapshot(automationPaymentTarget), {
      candidate: automationTarget,
      appliedVersion: version,
    })
  ).toEqual([previewAutomationQueues.manual, ...paymentQueueIds]);
});

const holdCleanupTarget: PreviewTarget = {
  ...paymentTarget,
  holdCleanupQueue: previewHoldCleanupQueue.queueId,
};
const holdCleanupQueueOf = (service: PreviewServiceReadback | undefined) =>
  service?.template?.containers[0]?.env?.find(
    ({ name }) => name === previewHoldCleanupQueue.variable
  );
const holdCleanupQueueIds = [
  ...paymentQueueIds,
  previewHoldCleanupQueue.queueId,
];

test("the manual hold cleanup queue requires the payment queue opt-in and names only its queue", () => {
  for (const schema of [PreviewCandidate, PreviewTarget]) {
    const valid = Schema.is(schema);
    expect(valid(holdCleanupTarget)).toBe(true);
    expect(
      valid({
        ...automationPaymentTarget,
        holdCleanupQueue: previewHoldCleanupQueue.queueId,
      })
    ).toBe(true);
    const { paymentQueues: _payments, ...withoutPayments } = holdCleanupTarget;
    for (const invalid of [
      withoutPayments,
      { ...b, holdCleanupQueue: previewHoldCleanupQueue.queueId },
      { ...cacheTarget, holdCleanupQueue: previewHoldCleanupQueue.queueId },
      { ...providerTarget, holdCleanupQueue: previewHoldCleanupQueue.queueId },
      {
        ...automationTarget,
        holdCleanupQueue: previewHoldCleanupQueue.queueId,
      },
      { ...holdCleanupTarget, holdCleanupQueue: "enabled" },
      {
        ...holdCleanupTarget,
        holdCleanupQueue: "workspace-reservation-hold-cleanup",
      },
      {
        ...holdCleanupTarget,
        holdCleanupQueue:
          previewPaymentQueues["workspace-paid-fulfillment"].queueId,
      },
    ]) {
      expect(valid(invalid)).toBe(false);
    }
  }
});

test("only the API of an opted-in generation schedules hold cleanup on the dedicated queue", () => {
  for (const target of [
    a,
    cacheTarget,
    providerTarget,
    automationTarget,
    paymentTarget,
    automationPaymentTarget,
  ]) {
    for (const role of previewRoles) {
      expect(holdCleanupQueueOf(readback(role, target))).toBeUndefined();
    }
  }
  for (const role of previewRoles) {
    const service = readback(role, holdCleanupTarget);
    expect(holdCleanupQueueOf(service)).toEqual(
      role === "api"
        ? {
            name: "WORKSPACE_RESERVATION_HOLD_CLEANUP_TASKS_QUEUE_ID",
            value: "workspace-reservation-hold-cleanup-preview",
          }
        : undefined
    );
    // The payment queues and the tagged worker destination stay in place.
    expect(paymentQueuesOf(service)).toEqual(
      paymentQueuesOf(readback(role, paymentTarget))
    );
    expect(service.template?.containers[0]?.env).toEqual(
      expect.arrayContaining([
        { name: "WORKSPACE_TASKS_PROJECT_ID", value: previewProject },
        { name: "WORKSPACE_TASKS_LOCATION", value: "europe-west1" },
        { name: "WORKSPACE_TASKS_AUDIENCE", value: originFor("tasks-worker") },
        {
          name: "WORKSPACE_PREVIEW_WORKER_ORIGIN",
          value: taggedCloudRunOrigin(
            originFor("tasks-worker"),
            previewWorkerTag(holdCleanupTarget)
          ),
        },
      ])
    );
    verifyPreviewRouting(role, service, holdCleanupTarget);
  }
  // Enabling or removing the queue is a new generation for every service.
  expect(previewWorkerTag(holdCleanupTarget)).not.toBe(
    previewWorkerTag(paymentTarget)
  );
  expect(
    versionFromAppliedCandidate(snapshot(holdCleanupTarget), holdCleanupTarget)
  ).toBe(holdCleanupTarget.databaseVersion);
});

test("hold cleanup retries and readback reject a missing, swapped or stray queue", () => {
  // Only the API's settings differ; the readback rejects each worker's
  // generation and the deploy replaces it.
  expect(() =>
    versionFromAppliedCandidate(
      new Map([["api", readback("api", paymentTarget)]]),
      holdCleanupTarget
    )
  ).toThrow("different backend candidate");
  expect(() =>
    versionFromAppliedCandidate(
      new Map([["api", readback("api", holdCleanupTarget)]]),
      paymentTarget
    )
  ).toThrow("different backend candidate");
  for (const role of previewRoles) {
    expect(() =>
      verifyPreviewRouting(
        role,
        readback(role, paymentTarget),
        holdCleanupTarget
      )
    ).toThrow("did not converge");
    expect(() =>
      verifyPreviewRouting(
        role,
        readback(role, holdCleanupTarget),
        paymentTarget
      )
    ).toThrow("did not converge");
  }
  const api = readback("api", holdCleanupTarget);
  for (const drift of [
    withEnvironment(api, (env) =>
      env.filter(({ name }) => name !== previewHoldCleanupQueue.variable)
    ),
    ...[
      "workspace-reservation-hold-cleanup",
      previewPaymentQueues["workspace-paid-fulfillment"].queueId,
    ].map((queueId) =>
      withEnvironment(api, (env) =>
        env.map((item) =>
          item.name === previewHoldCleanupQueue.variable
            ? { name: item.name, value: queueId }
            : item
        )
      )
    ),
  ]) {
    expect(() => verifyPreviewRouting("api", drift, holdCleanupTarget)).toThrow(
      "destination"
    );
    expect(() =>
      versionFromAppliedCandidate(new Map([["api", drift]]), holdCleanupTarget)
    ).toThrow("different backend candidate");
  }
  const stray = {
    name: previewHoldCleanupQueue.variable,
    value: previewHoldCleanupQueue.queueId,
  };
  for (const [role, target] of [
    ["tasks-worker", holdCleanupTarget],
    ["scheduler-worker", holdCleanupTarget],
    ["api", paymentTarget],
    ["api", providerTarget],
  ] as const) {
    const service = withEnvironment(readback(role, target), (env) => [
      ...env,
      stray,
    ]);
    expect(() => verifyPreviewRouting(role, service, target)).toThrow(
      "destination"
    );
  }
});

test("the hold cleanup queue must be running, private and open to the API that schedules cleanups", () => {
  const queues = previewManualQueues(holdCleanupTarget);
  expect(queues.map(({ queueId }) => queueId)).toEqual(holdCleanupQueueIds);
  const holdCleanup = queues.at(-1);
  if (!holdCleanup) throw new Error("Missing hold cleanup queue");
  expect(holdCleanup).toEqual({
    queueId: previewHoldCleanupQueue.queueId,
    purpose: "reservation hold cleanup",
    enqueuers: [previewRuntimeAccounts.api],
  });
  const grant = (role: string, accounts: readonly string[]) => ({
    role,
    members: accounts.map((email) => `serviceAccount:${email}`),
  });
  const apiEnqueuer = {
    bindings: [
      grant("roles/cloudtasks.enqueuer", [previewRuntimeAccounts.api]),
    ],
  };
  const running = {
    name: previewQueueName(previewHoldCleanupQueue.queueId),
    state: "RUNNING",
    retryConfig: { maxRetryDuration: "3600s" },
  };
  const decodeQueue = Schema.decodeUnknownSync(PreviewQueueReadback);
  requirePreviewManualQueue(holdCleanup, decodeQueue(running), apiEnqueuer);
  for (const retryConfig of [
    undefined,
    {},
    { maxRetryDuration: "0s" },
    { maxRetryDuration: "7200s" },
  ]) {
    expect(() =>
      requirePreviewManualQueue(
        holdCleanup,
        decodeQueue({ ...running, retryConfig }),
        apiEnqueuer
      )
    ).toThrow("retry duration");
  }
  for (const queue of [
    { ...running, state: "PAUSED" },
    { ...running, httpTarget: {} },
    {
      ...running,
      name: previewQueueName("workspace-reservation-hold-cleanup"),
    },
    {
      ...running,
      name: previewQueueName(
        previewPaymentQueues["workspace-paid-fulfillment"].queueId
      ),
    },
  ]) {
    expect(() =>
      requirePreviewManualQueue(holdCleanup, queue, apiEnqueuer)
    ).toThrow("per-task HTTP targets");
  }
  expect(() =>
    requirePreviewManualQueue(holdCleanup, running, {
      bindings: [
        {
          role: "roles/cloudtasks.enqueuer",
          members: [`serviceAccount:${previewRuntimeAccounts.api}`, "allUsers"],
        },
      ],
    })
  ).toThrow("public IAM binding");
  for (const policy of [
    enqueuerPolicy,
    {
      bindings: [grant("roles/cloudtasks.admin", [previewRuntimeAccounts.api])],
    },
    {
      bindings: [
        {
          ...grant("roles/cloudtasks.enqueuer", [previewRuntimeAccounts.api]),
          condition: {
            expression: "request.time < timestamp('2099-01-01T00:00:00Z')",
          },
        },
      ],
    },
  ]) {
    expect(() =>
      requirePreviewManualQueue(holdCleanup, running, policy)
    ).toThrow("may enqueue");
  }
  requirePreviewTasksInvokerUsers([holdCleanup], {
    bindings: [
      grant("roles/iam.serviceAccountUser", [previewRuntimeAccounts.api]),
    ],
  });
  expect(() =>
    requirePreviewTasksInvokerUsers([holdCleanup], {
      bindings: [
        grant("roles/iam.serviceAccountUser", [previewRuntimeAccounts.worker]),
      ],
    })
  ).toThrow("act as the tasks invoker");
});

test("hold cleanup drains before a new tasks worker generation, after disabling, a partial update or cleanup", () => {
  const current = snapshot(holdCleanupTarget);
  const version = holdCleanupTarget.databaseVersion;
  // Cleanup and a deploy without a matching applied generation.
  expect(previewQueuesToDrain(current)).toEqual(holdCleanupQueueIds);
  expect(
    previewQueuesToDrain(current, { candidate: holdCleanupTarget })
  ).toEqual(holdCleanupQueueIds);
  // Only an exact retry onto the same ready tasks worker keeps pending work.
  expect(
    previewQueuesToDrain(current, {
      candidate: holdCleanupTarget,
      appliedVersion: version,
    })
  ).toEqual([]);
  // Disabling the queue still drains it, along with the replaced worker's
  // payment queues.
  expect(
    previewQueuesToDrain(current, {
      candidate: paymentTarget,
      appliedVersion: version,
    })
  ).toEqual(holdCleanupQueueIds);
  expect(
    previewQueuesToDrain(current, {
      candidate: providerTarget,
      appliedVersion: version,
    })
  ).toEqual(holdCleanupQueueIds);
  // Enabling it on a running payment generation drains what is in use.
  expect(
    previewQueuesToDrain(snapshot(paymentTarget), {
      candidate: holdCleanupTarget,
      appliedVersion: version,
    })
  ).toEqual(holdCleanupQueueIds);
  // A partial apply that replaced only the API scheduled cleanups for a
  // worker tag that never started; they must drain even on a rollback to the
  // payment generation that keeps its own tasks worker.
  const partial = snapshot(paymentTarget);
  partial.set("api", readback("api", holdCleanupTarget));
  expect(previewQueuesToDrain(partial)).toEqual(holdCleanupQueueIds);
  expect(
    previewQueuesToDrain(partial, {
      candidate: paymentTarget,
      appliedVersion: version,
    })
  ).toEqual([previewHoldCleanupQueue.queueId]);
  expect(
    previewQueuesToDrain(partial, {
      candidate: holdCleanupTarget,
      appliedVersion: version,
    })
  ).toEqual(holdCleanupQueueIds);
});

test("existing modes keep their generation and environment", () => {
  // Worker tags recorded before the API Calendar opt-in existed.
  for (const [target, tag] of [
    [b, "g-6965375e170765d6"],
    // Cache tag as of every role naming the cache invalidation queue.
    [cacheTarget, "g-ff0e0f477a8d7bd1"],
    [{ ...b, dotyposVersions, workerInvokers }, "g-2325e717c179593d"],
    [providerTarget, "g-afa08a3c394741d9"],
    [automationTarget, "g-72f24b2ee6d7420d"],
    // Payment queue tags as of workers signing reservation links.
    [paymentTarget, "g-9f273951c2cf6a25"],
    [automationPaymentTarget, "g-ca875b0798112ddb"],
  ] as const) {
    expect(previewWorkerTag(target)).toBe(tag);
    expect(
      readback("api", target).template?.containers[0]?.env?.some(({ name }) =>
        name.startsWith("GOOGLE_CALENDAR_")
      )
    ).toBe(false);
  }
});

const cacheQueueSettings = (service: PreviewServiceReadback) =>
  service.template?.containers[0]?.env?.filter(
    ({ name }) => name === previewCacheInvalidationQueue.variable
  );
const cacheQueueSetting = {
  name: "WORKSPACE_CACHE_INVALIDATION_TASKS_QUEUE_ID",
  value: "workspace-cache-invalidation",
} as const;

test("every service names the cache invalidation queue only on the approved cache opt-in", () => {
  expect(previewCacheInvalidationQueue).toEqual({
    queueId: cacheQueueSetting.value,
    variable: cacheQueueSetting.name,
  });
  for (const target of [
    b,
    { ...b, workerInvokers },
    providerTarget,
    automationTarget,
    paymentTarget,
    holdCleanupTarget,
  ]) {
    for (const role of previewRoles) {
      expect(cacheQueueSettings(readback(role, target))).toEqual([]);
    }
  }
  for (const target of [
    cacheTarget,
    { ...cacheTarget, workerInvokers },
    { ...holdCleanupTarget, cacheInvalidation: cacheTarget.cacheInvalidation },
  ]) {
    const services = snapshot(target);
    for (const [role, service] of services) {
      expect(cacheQueueSettings(service)).toEqual([cacheQueueSetting]);
      expect(() => verifyPreviewRouting(role, service, target)).not.toThrow();
    }
    expect(versionFromAppliedCandidate(services, target)).toBe(
      target.databaseVersion
    );
  }
});

test.each(previewRoles)(
  "rejects a missing, drifted or stray cache queue setting on the %s retry and readback",
  (role) => {
    type Environment = Parameters<Parameters<typeof withEnvironment>[1]>[0];
    const without = (env: Environment) =>
      env.filter(({ name }) => name !== cacheQueueSetting.name);
    const naming = (value: string) => (env: Environment) => [
      ...without(env),
      { name: cacheQueueSetting.name, value },
    ];
    for (const [target, change] of [
      // A cache pilot generation from before every role named the queue.
      [cacheTarget, without],
      [{ ...cacheTarget, workerInvokers }, without],
      [cacheTarget, naming("workspace-cache-invalidation-preview")],
      [cacheTarget, naming(previewAutomationQueues.manual)],
      // Worker invokers alone never approve cache publishing.
      [{ ...b, workerInvokers }, naming(cacheQueueSetting.value)],
      [providerTarget, naming(cacheQueueSetting.value)],
      [holdCleanupTarget, naming(cacheQueueSetting.value)],
      [b, naming(cacheQueueSetting.value)],
      [
        b,
        (env: Environment) => [
          ...env,
          secret(cacheQueueSetting.name, "synthetic-unexpected-queue", "1"),
        ],
      ],
    ] as const) {
      const drift = withEnvironment(readback(role, target), change);
      expect(() =>
        versionFromAppliedCandidate(new Map([[role, drift]]), target)
      ).toThrow("different backend candidate");
      expect(() => verifyPreviewRouting(role, drift, target)).toThrow(
        "destination"
      );
    }
  }
);

const apiCalendarTarget: PreviewTarget = {
  ...b,
  apiCalendar: { googleCalendarVersions },
};
const calendarBindings = (service: PreviewServiceReadback) =>
  service.template?.containers[0]?.env?.filter(({ name }) =>
    name.startsWith("GOOGLE_CALENDAR_")
  );
const apiCalendarSecrets = Object.entries(googleCalendarVersions).map(
  ([name, version]) => secret(name, secretName(name), version)
);

test("the API Calendar opt-in needs every pinned version and matches worker providers", () => {
  for (const schema of [PreviewCandidate, PreviewTarget]) {
    const valid = Schema.is(schema);
    expect(valid(apiCalendarTarget)).toBe(true);
    expect(
      valid({ ...providerTarget, apiCalendar: { googleCalendarVersions } })
    ).toBe(true);
    for (const invalid of [
      { ...b, apiCalendar: {} },
      {
        ...b,
        apiCalendar: {
          googleCalendarVersions: { GOOGLE_CALENDAR_PRIVATE_KEY: "21" },
        },
      },
      {
        ...b,
        apiCalendar: {
          googleCalendarVersions: {
            ...googleCalendarVersions,
            GOOGLE_CALENDAR_SALES_ID: "latest",
          },
        },
      },
      {
        ...providerTarget,
        apiCalendar: {
          googleCalendarVersions: {
            ...googleCalendarVersions,
            GOOGLE_CALENDAR_PRIVATE_KEY: "25",
          },
        },
      },
    ]) {
      expect(valid(invalid)).toBe(false);
    }
  }
});

test("API-only Calendar binds the dedicated secrets on the API and keeps workers unchanged", () => {
  for (const role of previewRoles) {
    const service = readback(role, apiCalendarTarget);
    expect(calendarBindings(service)).toEqual(
      role === "api" ? apiCalendarSecrets : []
    );
    if (role !== "api") {
      expect(providerBindings(service)).toEqual([]);
    }
    verifyPreviewRouting(role, service, apiCalendarTarget);
  }
  expect(
    versionFromAppliedCandidate(snapshot(apiCalendarTarget), apiCalendarTarget)
  ).toBe(apiCalendarTarget.databaseVersion);
});

test("both opt-ins bind the same calendar versions on the API and workers", () => {
  const target = { ...providerTarget, apiCalendar: { googleCalendarVersions } };
  for (const role of previewRoles) {
    const service = readback(role, target);
    expect(calendarBindings(service)).toEqual(apiCalendarSecrets);
    verifyPreviewRouting(role, service, target);
  }
  expect(previewWorkerTag(target)).not.toBe(previewWorkerTag(providerTarget));
});

test("feature flag overrides reach every role and make a new generation", () => {
  const overrides = { cowork_passes: true, qr_payments: false };
  const target: PreviewTarget = { ...b, featureFlagOverrides: overrides };
  const overridesOf = (role: PreviewRole, of: PreviewTarget) =>
    readback(role, of).template?.containers[0]?.env?.flatMap(
      ({ name, value }) =>
        name === "POSTHOG_FEATURE_FLAG_OVERRIDES" ? [value] : []
    );
  for (const role of previewRoles) {
    expect(overridesOf(role, target)).toEqual([JSON.stringify(overrides)]);
    expect(overridesOf(role, b)).toEqual([]);
  }
  expect(
    new Set(
      [
        b,
        target,
        { ...b, featureFlagOverrides: { ...overrides, qr_payments: true } },
      ].map(previewWorkerTag)
    ).size
  ).toBe(3);
});

test("enabling, rotating or removing API Calendar creates a new generation", () => {
  const rotated: PreviewTarget = {
    ...b,
    apiCalendar: {
      googleCalendarVersions: {
        ...googleCalendarVersions,
        GOOGLE_CALENDAR_SALES_ID: "26",
      },
    },
  };
  const tags = new Set(
    [b, apiCalendarTarget, rotated].flatMap((target) => [
      previewWorkerTag(target),
      previewRevision("api", target),
    ])
  );
  expect(tags.size).toBe(6);
});

test("API Calendar retries and readback reject added, dropped or rotated versions", () => {
  const rotated = {
    ...apiCalendarTarget,
    apiCalendar: {
      googleCalendarVersions: {
        ...googleCalendarVersions,
        GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "27",
      },
    },
  };
  const applied = new Map([
    ["api" as const, readback("api", apiCalendarTarget)],
  ]);
  for (const retry of [rotated, b]) {
    expect(() => versionFromAppliedCandidate(applied, retry)).toThrow(
      "different backend candidate"
    );
  }
  expect(() =>
    versionFromAppliedCandidate(
      new Map([["api", readback("api", b)]]),
      apiCalendarTarget
    )
  ).toThrow("different backend candidate");
  const api = readback("api", apiCalendarTarget);
  for (const drift of [
    withEnvironment(api, (env) =>
      env.filter(({ name }) => name !== "GOOGLE_CALENDAR_PRIVATE_KEY")
    ),
    withEnvironment(api, (env) =>
      env.map((item) =>
        item.name === "GOOGLE_CALENDAR_SALES_ID"
          ? secret(
              item.name,
              "workspace-nightly-google-calendar-sales-id",
              "22"
            )
          : item
      )
    ),
  ]) {
    expect(() => verifyPreviewRouting("api", drift, apiCalendarTarget)).toThrow(
      "destination"
    );
  }
  // Worker-only keeps Calendar off the API.
  const stray = withEnvironment(readback("api", providerTarget), (env) => [
    ...env,
    ...apiCalendarSecrets,
  ]);
  expect(() => verifyPreviewRouting("api", stray, providerTarget)).toThrow(
    "destination"
  );
  const worker = withEnvironment(
    readback("tasks-worker", apiCalendarTarget),
    (env) => [...env, ...apiCalendarSecrets]
  );
  expect(() =>
    verifyPreviewRouting("tasks-worker", worker, apiCalendarTarget)
  ).toThrow("destination");
});

test("changing API Calendar requires the manual automation queue to drain before replacing workers", () => {
  const combined = {
    ...automationTarget,
    apiCalendar: { googleCalendarVersions },
  };
  for (const [current, next] of [
    [automationTarget, combined],
    [combined, automationTarget],
  ] as const) {
    expect(
      requiresAutomationDrain(snapshot(current), next, next.databaseVersion)
    ).toBe(true);
    expect(
      requiresAutomationDrain(snapshot(next), next, next.databaseVersion)
    ).toBe(false);
  }
});

const cacheQueueRow = (status = "created"): PreviewStackStateRow => ({
  status,
  attr: { name: previewQueueName(previewCacheQueue.queueId) },
});

test("the stack owns only the cache queue its state records, and never adopts another", () => {
  const pairedCache = { ...cacheTarget, workerInvokers };
  // The first opt-in creates the queue.
  expect(previewCacheQueueOwner(undefined, false)).toBe("absent");
  // An interrupted create leaves a row without attributes.
  for (const status of ["creating", "created", "replacing", "unknown"]) {
    expect(() => previewCacheQueueOwner({ status }, true)).toThrow(
      "Cannot verify ownership"
    );
  }
  expect(
    previewCacheQueueOwner(
      { status: "updating", old: { attr: cacheQueueRow().attr } },
      true
    )
  ).toBe("stack");
  for (const status of ["created", "updated", "deleting"]) {
    expect(previewCacheQueueOwner(cacheQueueRow(status), true)).toBe("stack");
  }
  // A recorded queue that is gone holds no tasks to drain.
  expect(previewCacheQueueOwner(cacheQueueRow(), false)).toBe("absent");
  expect(() =>
    previewCacheQueueOwner(
      { status: "created", attr: { name: previewQueueName("other-queue") } },
      true
    )
  ).toThrow("unexpected cache invalidation queue");

  const foreign = previewCacheQueueOwner(undefined, true);
  expect(foreign).toBe("foreign");
  for (const target of [cacheTarget, pairedCache]) {
    expect(() => requirePreviewCacheQueueOwner(foreign, target)).toThrow(
      "another owner"
    );
    for (const owner of ["absent", "stack"] as const) {
      expect(() => requirePreviewCacheQueueOwner(owner, target)).not.toThrow();
    }
  }
  // Without the opt-in the stack leaves another owner's queue alone.
  for (const target of [b, { ...b, workerInvokers }, holdCleanupTarget]) {
    expect(() => requirePreviewCacheQueueOwner(foreign, target)).not.toThrow();
  }
  expect(previewStackQueues(foreign)).toEqual([]);
  expect(previewStackQueues("absent")).toEqual([]);
  expect(previewStackQueues("stack")).toEqual([previewCacheQueue.queueId]);
  expect(previewCacheQueue.queueId).toBe(previewCacheInvalidationQueue.queueId);
});

test("cache ownership reads the same object keys as Alchemy's bucket store", async () => {
  const keys = [
    previewCacheStackResources.queue,
    previewCacheStackResources.tasksInvoker,
    ...previewCacheInvokerGrants,
  ];
  const objects = new Map<string, string>();
  const reads = new Set<string>();
  await Effect.gen(function* () {
    const state = yield* makeBucketState({
      id: "gcs",
      label: "test bucket",
      objects: Effect.succeed({
        listKeys: () => Effect.succeed([]),
        listChildren: () => Effect.succeed([]),
        read: (key: string) =>
          Effect.sync(() => {
            reads.add(key);
            const text = objects.get(key);
            return text === undefined ? undefined : { text, version: "1" };
          }),
        write: (key: string, text: string) =>
          Effect.sync(() => {
            objects.set(key, text);
            return "1";
          }),
        delete: (key: string) =>
          Effect.sync(() => {
            objects.delete(key);
          }),
        deleteMany: () => Effect.die("Unexpected bulk delete"),
      }),
    });
    for (const fqn of keys) {
      yield* state.get({ stack: previewStackName, stage: previewStage, fqn });
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.runPromise
  );
  for (const id of keys) expect(reads.has(previewStackStateKey(id))).toBe(true);
});

test("the stack state row decodes from an Alchemy row with fields it ignores", () => {
  const row = Schema.decodeUnknownSync(PreviewStackStateRow)({
    status: "created",
    fqn: previewCacheStackResources.queue,
    logicalId: previewCacheStackResources.queue,
    instanceId: "synthetic",
    providerVersion: 0,
    downstream: [],
    bindings: [],
    props: { queueId: previewCacheQueue.queueId, location: "europe-west1" },
    attr: {
      name: previewQueueName(previewCacheQueue.queueId),
      queueId: previewCacheQueue.queueId,
      state: "RUNNING",
    },
  });
  expect(previewCacheQueueOwner(row, true)).toBe("stack");
});

test("the stack's cache queue drains before an opt-out, a new generation or cleanup", () => {
  const stackQueues = [previewCacheQueue.queueId];
  const current = snapshot(cacheTarget);
  const version = cacheTarget.databaseVersion;
  const pairedCache = { ...cacheTarget, workerInvokers };
  // Cleanup and opt-out delete the queue.
  expect(previewQueuesToDrain(current, { stackQueues })).toEqual(stackQueues);
  expect(
    previewQueuesToDrain(current, {
      candidate: b,
      appliedVersion: version,
      stackQueues,
    })
  ).toEqual(stackQueues);
  // A new tasks worker generation strands tasks addressed to the old tag.
  for (const candidate of [{ ...b, ...pairedCache }, pairedCache]) {
    expect(previewQueuesToDrain(current, { candidate, stackQueues })).toEqual(
      stackQueues
    );
  }
  // Only the same ready tasks worker keeps pending invalidations.
  expect(
    previewQueuesToDrain(current, {
      candidate: cacheTarget,
      appliedVersion: version,
      stackQueues,
    })
  ).toEqual([]);
  // A partial apply can create the queue before any service names it, and an
  // earlier generation's template may predate the queue setting.
  // Generations from before every role named the queue carry another label.
  const legacy = new Map(
    [...current].map(([role, service]) => [
      role,
      {
        ...withEnvironment(service, (env) =>
          env.filter(
            ({ name }) => name !== previewCacheInvalidationQueue.variable
          )
        ),
        labels: { ...service.labels, [previewGenerationLabel]: "legacy" },
      },
    ])
  );
  for (const services of [snapshot(b), legacy]) {
    expect(previewQueuesToDrain(services, { stackQueues })).toEqual(
      stackQueues
    );
    expect(
      previewQueuesToDrain(services, {
        candidate: cacheTarget,
        appliedVersion: version,
        stackQueues,
      })
    ).toEqual(stackQueues);
  }
  // A queue the stack does not hold is neither read nor drained, even on the
  // first opt-in or when another owner's queue has the same name.
  expect(previewQueuesToDrain(snapshot(b), { candidate: cacheTarget })).toEqual(
    []
  );
  expect(previewQueuesToDrain(current)).toEqual([]);
  // The cache opt-out replaces the tasks worker, so every queue drains with
  // the cache queue; an exact retry keeps them all.
  const combined = {
    ...holdCleanupTarget,
    cacheInvalidation: cacheTarget.cacheInvalidation,
  };
  const everyQueue = [...holdCleanupQueueIds, ...stackQueues];
  for (const candidate of [undefined, holdCleanupTarget]) {
    expect(
      previewQueuesToDrain(snapshot(combined), {
        candidate,
        appliedVersion: combined.databaseVersion,
        stackQueues,
      })
    ).toEqual(everyQueue);
  }
  expect(
    previewQueuesToDrain(snapshot(combined), {
      candidate: combined,
      appliedVersion: combined.databaseVersion,
      stackQueues,
    })
  ).toEqual([]);
});

const grantRow = (
  invoker: string,
  removalPolicy?: string
): PreviewStackStateRow => ({
  status: "created",
  removalPolicy,
  props: { name: `projects/${previewProject}/serviceAccounts/${invoker}` },
});

const grantRows = (invoker: string, removalPolicy?: string) =>
  new Map(
    previewCacheInvokerGrants.map((id) => [
      id,
      grantRow(invoker, removalPolicy),
    ])
  );

test("an apply never removes the operator's paired invoker grants before the stack retains them", () => {
  const pairedCache = { ...cacheTarget, workerInvokers };
  const paired = { ...b, workerInvokers };
  const previous = snapshot(pairedCache);
  const legacyRows = grantRows(workerInvokers.tasks);
  for (const candidate of [paired, { ...holdCleanupTarget, workerInvokers }]) {
    expect(() =>
      requirePreviewCacheGrantRetention(legacyRows, previous, candidate)
    ).toThrow("before removing its invoker grants");
  }
  // A separate paired invoker would replace the legacy grants.
  const otherInvoker = sandboxServiceAccount("other-tasks", previewProject);
  const moved = {
    ...pairedCache,
    workerInvokers: { ...workerInvokers, tasks: otherInvoker },
    cacheInvalidation: {
      ...pairedCache.cacheInvalidation,
      invokerEmail: otherInvoker,
    },
  };
  expect(() =>
    requirePreviewCacheGrantRetention(legacyRows, previous, moved)
  ).toThrow("before removing its invoker grants");
  // Keeping the paired cache pilot records the retention on the same rows.
  expect(() =>
    requirePreviewCacheGrantRetention(legacyRows, previous, pairedCache)
  ).not.toThrow();
  const retained = grantRows(workerInvokers.tasks, "retain");
  for (const candidate of [paired, moved, b]) {
    expect(() =>
      requirePreviewCacheGrantRetention(retained, previous, candidate)
    ).not.toThrow();
  }
  expect(() =>
    requirePreviewCacheGrantRetention(retained, previous, {
      ...cacheTarget,
      cacheInvalidation: moved.cacheInvalidation,
    })
  ).toThrow("Disable paired cache delivery");
  // The cache-only stack owns its dedicated invoker's grants and removes them.
  expect(() => requirePreviewCacheGrantRetention(legacyRows, previous)).toThrow(
    "before removing"
  );
  expect(() =>
    requirePreviewCacheGrantRetention(legacyRows, new Map())
  ).toThrow("before removing");
  expect(() =>
    requirePreviewCacheGrantRetention(retained, previous)
  ).not.toThrow();
  const cacheOnlyRows = new Map<string, PreviewStackStateRow>(
    grantRows(cacheTarget.cacheInvalidation.invokerEmail)
  );
  cacheOnlyRows.set(previewCacheStackResources.tasksInvoker, {
    status: "created",
    props: {
      member: `serviceAccount:${cacheTarget.cacheInvalidation.invokerEmail}`,
    },
  });
  expect(() =>
    requirePreviewCacheGrantRetention(cacheOnlyRows, snapshot(cacheTarget))
  ).not.toThrow();
  expect(() =>
    requirePreviewCacheGrantRetention(
      cacheOnlyRows,
      new Map([["api", readback("api", pairedCache)]])
    )
  ).toThrow("before removing");
  expect(() =>
    requirePreviewCacheGrantRetention(cacheOnlyRows, snapshot(cacheTarget), b)
  ).not.toThrow();
  // Replacing a destroy row with a retain row would orphan the old grants.
  expect(() =>
    requirePreviewCacheGrantRetention(
      cacheOnlyRows,
      snapshot(cacheTarget),
      moved
    )
  ).toThrow("Disable cache-only delivery");
  expect(() =>
    requirePreviewCacheGrantRetention(new Map(), snapshot(b), moved)
  ).not.toThrow();
  // A partial apply can leave only the Run grant while the worker has
  // already lost its invoker setting. Dropping that row revokes the grant.
  const onlyRunGrant = new Map(
    [...cacheOnlyRows].filter(
      ([id]) => id === previewCacheStackResources.tasksInvoker
    )
  );
  for (const candidate of [pairedCache, paired]) {
    expect(() =>
      requirePreviewCacheGrantRetention(onlyRunGrant, snapshot(b), candidate)
    ).toThrow("stack-managed task invoker");
  }
  expect(() =>
    requirePreviewCacheGrantRetention(onlyRunGrant, snapshot(b), moved)
  ).not.toThrow();
  // A later paired candidate makes the same invoker the operator's.
  expect(() =>
    requirePreviewCacheGrantRetention(cacheOnlyRows, snapshot(cacheTarget), {
      ...holdCleanupTarget,
      workerInvokers,
    })
  ).toThrow("stack-managed task invoker");
  expect(() =>
    requirePreviewCacheGrantRetention(new Map(), previous, paired)
  ).not.toThrow();
});
