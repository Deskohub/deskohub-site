import { describe, expect, test } from "bun:test";
import {
  previewDeliveryStep,
  previewDeliverySteps,
  previewEnvironmentSecretId,
  previewFoundationSecrets,
  previewQueueTopics,
  previewSandboxProjectNumber,
  previewServiceGrantProps,
  previewServiceInvokerLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { applyDeliveryOperation } from "./preview-delivery-operation";
import { applyDeliveryRetirement } from "./preview-delivery-retirement";
import {
  createSecretDeliveryStage,
  mutateRowJson,
  primaryPr,
  siblingPr,
} from "./preview-delivery-retirement.test-utils";
import { initialServiceBindings } from "./preview-initial-services.test-utils";

const { queueRemovalFixture } = await import(
  new URL("./preview-queue-removal.test-utils.mjs", import.meta.url).href
);
const { removeNextPreviewQueue } = await import(
  new URL("./remove-drained-queue.mjs", import.meta.url).href
);

const retiredQueues = async () => {
  const { mock, closed } = queueRemovalFixture();
  const current = await closed();
  for (const topic of previewQueueTopics) {
    expect(await removeNextPreviewQueue(current.options)).toEqual({
      state: "queue-removed",
      topic,
    });
  }
  const { input, stage } = await current.inspect(previewQueueTopics.length);
  const object = (id: string) =>
    mock.storage.objects.get(`${current.run.prefix}${id}.json`);
  return { current, mock, input, stage, object };
};

test("a worker invoker can be withdrawn only after its queue rows have gone and Alchemy has marked the exact member", async () => {
  const { current, mock, input, stage, object } = await retiredQueues();
  const role = "tasks-worker";
  const member = previewServiceInvokerLogicalIds[role];
  const stepId = "tasks-worker-invoker";
  const step = previewDeliveryStep(stepId);
  if (!step) throw new Error("Missing step");
  const policy = mock.running.get(
    previewServiceGrantProps(current.desired.resources, role).name
  ).policy;
  const policyEtag = stage.services.grants[member];
  expect(policy.etag).toBe(policyEtag);
  let asked = 0;
  const result = await applyDeliveryRetirement({
    ...input,
    stepId,
    policyEtag,
    authorize: async (owned: () => Promise<boolean>) => {
      asked++;
      expect(await owned()).toBe(true);
      expect(JSON.parse(object(member).text).status).toBe("deleting");
      expect(policy.etag).toBe(policyEtag);
      return true;
    },
  });
  expect(asked).toBe(1);
  expect(result?.policyEtag).toBe(policy.etag);
  expect(policy.etag).not.toBe(policyEtag);
  expect(policy.bindings).toEqual([]);
  expect(object(member)).toBeUndefined();
  expect(object("__lease__")).toBeUndefined();
  const after = { ...stage.generations };
  delete after[member];
  for (const row of step.rows) {
    for (const parent of row.parents) {
      expect(object(parent).generation).not.toBe(after[parent]);
      after[parent] = object(parent).generation;
    }
  }
  expect(result?.generations).toEqual(after);
}, 60000);

test("every cleanup plan retires just the next leaf or complete grant group and preserves all survivor pins", async () => {
  const { current, mock, input, stage, object } = await retiredQueues();
  let generations: Readonly<Record<string, string>> = stage.generations;
  const { grants } = stage.services;
  const settingsSecretName = `projects/${previewSandboxProjectNumber}/secrets/${previewEnvironmentSecretId(current.desired.environment_id, "settings")}`;
  const firstEtags = new Map<string, string>([
    ["tasks-worker", grants[previewServiceInvokerLogicalIds["tasks-worker"]]],
    [
      "scheduler-worker",
      grants[previewServiceInvokerLogicalIds["scheduler-worker"]],
    ],
    ["database", stage.foundation.access],
    [
      "settings",
      mock.sandbox.secrets.get(settingsSecretName)?.accessPolicy?.etag,
    ],
    ["tasks-invoker", stage.foundation.accountPolicies["tasks-invoker"]],
  ]);
  let absent = "";
  current.hooks.intercept = (url: URL, init: RequestInit) => {
    if (url.href === absent && init.method === "GET") {
      return Response.json(
        { error: { code: 404, status: "NOT_FOUND", message: "gone" } },
        { status: 404 }
      );
    }
  };
  for (const step of previewDeliverySteps) {
    absent = "";
    let asked = 0;
    const authorize = async (owned: () => Promise<boolean>) => {
      asked++;
      for (const row of step.rows)
        expect(JSON.parse(object(row.logicalId).text).status).toBe("deleting");
      expect(await owned()).toBe(true);
      return true;
    };
    const next = { ...input, generations, stepId: step.id };
    const id = step.rows.at(0)?.logicalId;
    if (!id) throw new Error("Missing row");
    const { attr } = JSON.parse(object(id).text);
    const plan = async () => {
      if (step.kind === "grant") {
        const policyEtag = firstEtags.get(step.target);
        const changed = await applyDeliveryRetirement({
          ...next,
          policyEtag,
          authorize,
        });
        expect(changed?.policyEtag).toBeDefined();
        expect(changed?.policyEtag).not.toBe(policyEtag);
        return changed;
      }
      const identity = attr.uid ?? attr.uniqueId ?? attr.etag;
      const urls = {
        service: `https://run.googleapis.com/v2/${attr.name}`,
        account: `https://iam.googleapis.com/v1/projects/${attr.project}/serviceAccounts/${encodeURIComponent(attr.email)}`,
        secret: `https://secretmanager.googleapis.com/v1/projects/${attr.project}/secrets/${attr.secretId}`,
      };
      const url = urls[step.kind];
      return applyDeliveryOperation({
        ...next,
        identity,
        remove: async (owned: () => Promise<boolean>) => {
          const approved = await authorize(owned);
          absent = url;
          return approved;
        },
      });
    };
    const result = await plan();
    expect(asked, `permission for ${step.id}`).toBe(1);
    expect(result, step.id).toBeDefined();
    const after = { ...generations };
    const parents = new Set(step.rows.flatMap((row) => row.parents));
    for (const row of step.rows) {
      expect(object(row.logicalId)).toBeUndefined();
      delete after[row.logicalId];
    }
    for (const parent of parents) {
      expect(object(parent).generation).not.toBe(after[parent]);
      after[parent] = object(parent).generation;
    }
    expect(result?.generations).toEqual(after);
    expect(object("__lease__")).toBeUndefined();
    generations = after;
  }
  expect(generations).toEqual({});
  expect(
    [...mock.storage.objects.keys()].filter((key) =>
      key.startsWith(current.run.prefix)
    )
  ).toHaveLength(0);
}, 60000);

test("neither a different member nor a changed survivor can make Alchemy write a marker", async () => {
  const { current, stage, object, input } = await retiredQueues();
  const role = "tasks-worker";
  const id = previewServiceInvokerLogicalIds[role];
  const peer = previewServiceInvokerLogicalIds["scheduler-worker"];
  const member = object(id);
  const original = JSON.parse(member.text);
  const replace = JSON.parse(object(peer).text);
  let asked = 0;
  const plan = {
    ...input,
    stepId: "tasks-worker-invoker",
    policyEtag: stage.services.grants[id],
    authorize: async () => {
      asked++;
      return true;
    },
  };
  const writes: string[] = [];
  current.hooks.intercept = (url: URL, init: RequestInit) => {
    if (
      init.method === "POST" &&
      !url.searchParams.get("name")?.endsWith("__lease__.json")
    )
      writes.push(url.host);
  };
  for (const change of [
    { stepId: "constructor" },
    { stepId: "scheduler-worker-invoker" },
    { stepId: "tasks-worker-service" },
    {
      bindings: {
        ...plan.bindings,
        database: { ...plan.bindings.database, version: "2" },
      },
    },
    { authorize: undefined },
    { policyEtag: "?" },
    { generations: { ...plan.generations, [id]: "0" } },
  ])
    expect(
      await applyDeliveryRetirement({ ...plan, ...change })
    ).toBeUndefined();
  for (const change of [
    { status: "creating" },
    { resourceType: "Other.Type" },
    { removalPolicy: "retain" },
    { removalPolicy: undefined },
    { attr: replace.attr },
    { props: replace.props },
    { bindings: [{}] },
    { downstream: [peer] },
    { adoptionBlocked: true },
    { propsIncomplete: true },
  ]) {
    member.text = JSON.stringify({ ...original, ...change });
    expect(await applyDeliveryRetirement(plan)).toBeUndefined();
    expect(writes, Object.keys(change).join()).toEqual([]);
  }
  member.text = JSON.stringify(original);
  const survivor = object(peer);
  survivor.text = JSON.stringify({ ...replace, props: original.props });
  expect(await applyDeliveryRetirement(plan)).toBeUndefined();
  expect(asked).toBe(0);
  expect(writes).toEqual([]);
}, 60000);

const readyForRemoval = async () => {
  const { current, stage, object, input } = await retiredQueues();
  let generations = stage.generations;
  for (const role of ["tasks-worker", "scheduler-worker"] as const) {
    const invoker = await applyDeliveryRetirement({
      ...input,
      generations,
      stepId: `${role}-invoker`,
      policyEtag: stage.services.grants[previewServiceInvokerLogicalIds[role]],
      authorize: async () => true,
    });
    if (!invoker) throw new Error("Expected retired worker grant");
    generations = invoker.generations;
  }
  const stepId = "tasks-worker-service";
  const service = previewDeliveryStep(stepId)?.rows[0];
  if (!service) throw new Error("Missing step");
  const item = object(service.logicalId);
  const row = JSON.parse(item.text);
  const plan = { ...input, stepId, identity: row.attr.uid, generations };
  return { current, object, plan, item, row, service };
};

test("a service delete needs the original PR, image, account, uid and one isolated leaf in the plan", async () => {
  const { current, object, plan, item, row } = await readyForRemoval();
  const peer = previewDeliveryStep("api-service")?.rows.at(0)?.logicalId;
  if (!peer) throw new Error("Unexpected graph");
  const sibling = JSON.parse(object(peer).text);
  const target = {
    ...plan,
    remove: async () => {
      throw new Error("unexpected call");
    },
  };
  const writes: string[] = [];
  current.hooks.intercept = (url: URL, init: RequestInit) => {
    if (
      init.method === "POST" &&
      !url.searchParams.get("name")?.endsWith("__lease__.json")
    )
      writes.push(url.host);
  };
  for (const change of [
    { stepId: "api-service" },
    { stepId: "tasks-worker-invoker" },
    { stepId: "unknown" },
    { identity: undefined },
    { identity: sibling.attr.uid },
    { identity: "" },
    {
      bindings: {
        ...plan.bindings,
        database: { ...plan.bindings.database, version: "4" },
      },
    },
    { remove: undefined },
  ])
    expect(
      await applyDeliveryOperation({ ...target, ...change })
    ).toBeUndefined();
  for (const change of [
    { props: sibling.props },
    { attr: sibling.attr },
    { attr: { ...row.attr, uid: sibling.attr.uid } },
    { attr: { ...row.attr, serviceAccount: sibling.attr.serviceAccount } },
    { attr: { ...row.attr, name: sibling.attr.name } },
    { attr: { ...row.attr, project: "other-project" } },
    { attr: { ...row.attr, location: "other-region" } },
    { attr: { ...row.attr, serviceId: sibling.attr.serviceId } },
    { attr: { ...row.attr, managedServiceAccount: true } },
    { attr: { ...row.attr, iamGrants: [{}] } },
    { attr: { ...row.attr, reconciling: true } },
    { attr: { ...row.attr, invokerIamDisabled: true } },
    { attr: { ...row.attr, generation: "2" } },
    {
      attr: {
        ...row.attr,
        latestReadyRevision: sibling.attr.latestReadyRevision,
      },
    },
    { attr: { ...row.attr, terminalConditionState: "CONDITION_FAILED" } },
    { removalPolicy: "retain" },
    { removalPolicy: undefined },
    { downstream: [peer] },
    { resourceType: "unapproved" },
    { bindings: [{}] },
    { adopting: true },
    { propsIncomplete: true },
  ]) {
    item.text = JSON.stringify({ ...row, ...change });
    expect(await applyDeliveryOperation(target)).toBeUndefined();
    expect(writes, JSON.stringify(Object.keys(change))).toEqual([]);
  }
}, 60000);
test("a callback alone cannot drop a service that is still present or retry its removal", async () => {
  const { object, plan, service } = await readyForRemoval();
  let calls = 0;
  const remove = async (held: () => Promise<boolean>) => {
    calls++;
    expect(await held()).toBe(true);
    return true;
  };
  expect(await applyDeliveryOperation({ ...plan, remove })).toBeUndefined();
  expect(calls).toBe(1);
  expect(JSON.parse(object(service.logicalId).text).status).toBe("deleting");
  expect(await applyDeliveryOperation({ ...plan, remove })).toBeUndefined();
  expect(calls).toBe(1);
}, 60000);

describe("settings and database secret grant retirement", () => {
  const settingsSecretId = previewFoundationSecrets.settings.secret;
  const settingsAccessors = previewFoundationSecrets.settings.accessors;
  const databaseAccessors = previewFoundationSecrets.database.accessors;

  test("settings-access revokes only the settings secret policy, preserves all retained rows, and ignores caller target overrides", async () => {
    const stage = await createSecretDeliveryStage({
      fromStepId: "settings-access",
    });
    const dbPolicyBefore = structuredClone(stage.secrets.database.policy);
    const settingsPolicy = stage.secrets.settings.policy;
    const beforeEtag = settingsPolicy.etag;
    let asked = 0;

    const result = await applyDeliveryRetirement({
      bindings: stage.bindings,
      accessToken: stage.accessToken,
      request: stage.request,
      generations: stage.generations,
      stepId: "settings-access",
      policyEtag: beforeEtag,
      ...{ target: "database", purpose: "database" },
      authorize: async (owned) => {
        asked += 1;
        expect(await owned()).toBe(true);
        expect(stage.rowSummary(settingsAccessors.api).status).toBe("deleting");
        expect(stage.rowSummary(settingsAccessors.worker).status).toBe(
          "deleting"
        );
        expect(settingsPolicy.etag).toBe(beforeEtag);
        return true;
      },
    });

    expect(asked).toBe(1);
    expect(result?.policyEtag).toBe(settingsPolicy.etag);
    expect(result?.policyEtag).not.toBe(beforeEtag);
    expect(settingsPolicy.bindings).toEqual([]);
    expect(stage.secrets.database.policy).toEqual(dbPolicyBefore);
    expect(
      stage.gcpCalls.every((call) => call.url.includes("-settings:"))
    ).toBe(true);
    expect(stage.gcpCalls.some((call) => call.url.includes("-database:"))).toBe(
      false
    );
    expect(stage.object(settingsAccessors.api)).toBeUndefined();
    expect(stage.object(settingsAccessors.worker)).toBeUndefined();
    expect(stage.object(settingsSecretId)).toBeDefined();
    expect(stage.rowSummary(settingsSecretId).downstream).toEqual([]);
    expect(stage.currentSibling()).toEqual(stage.siblingSnapshot());
  });

  test("refuses settings-access on wrong purpose, wrong step order, other PR, tampered member or survivor rows before any marker write", async () => {
    const stage = await createSecretDeliveryStage({
      fromStepId: "settings-access",
    });
    const apiRow = stage.object(settingsAccessors.api);
    const workerRow = stage.object(settingsAccessors.worker);
    const secretRow = stage.object(settingsSecretId);
    if (!apiRow || !workerRow || !secretRow) {
      throw new Error("Missing settings-access stage rows");
    }
    const originalApiText = apiRow.text;
    const originalApi = JSON.parse(originalApiText);
    const originalSecretText = secretRow.text;

    let asked = 0;
    const base = {
      bindings: stage.bindings,
      accessToken: stage.accessToken,
      request: stage.request,
      generations: stage.generations,
      stepId: "settings-access",
      policyEtag: stage.secrets.settings.policy.etag,
      authorize: async () => {
        asked += 1;
        return true;
      },
    };

    for (const override of [
      { stepId: "settings-secret" },
      { stepId: "database-access" },
      { stepId: "database-secret" },
      { stepId: "tasks-invocation" },
      { stepId: "dotypos-access" },
      { stepId: "constructor" },
      { policyEtag: "?" },
      { authorize: undefined },
      { bindings: initialServiceBindings(siblingPr) },
      {
        bindings: {
          ...stage.bindings,
          database: { ...stage.bindings.database, version: "2" },
        },
      },
      { generations: { ...stage.generations, [settingsSecretId]: "9999" } },
    ]) {
      expect(
        await applyDeliveryRetirement(Object.assign({}, base, override))
      ).toBeUndefined();
    }
    expect(asked).toBe(0);
    expect(stage.rowWrites()).toEqual([]);
    expect(stage.gcpCalls).toEqual([]);

    // Step-order refusal: settings-access cannot run while database-access or database-secret still exist.
    for (const earlierStep of ["database-access", "database-secret"] as const) {
      const earlier = await createSecretDeliveryStage({
        fromStepId: earlierStep,
      });
      expect(
        await applyDeliveryRetirement({
          bindings: earlier.bindings,
          accessToken: earlier.accessToken,
          request: earlier.request,
          generations: earlier.generations,
          stepId: "settings-access",
          policyEtag: earlier.secrets.settings.policy.etag,
          authorize: async () => {
            asked += 1;
            return true;
          },
        })
      ).toBeUndefined();
      expect(earlier.gcpCalls).toEqual([]);
    }

    // Tampered member row (database secret name, sibling secret name, worker member on api row, wrong status/policy).
    for (const mutation of [
      {
        props: {
          ...originalApi.props,
          name: stage.secrets.database.numberedName,
        },
      },
      {
        attr: {
          ...originalApi.props,
          name: stage.secrets.database.numberedName,
        },
      },
      {
        props: {
          ...originalApi.props,
          member: `serviceAccount:${stage.target.desired.resources.service_accounts.worker}`,
        },
      },
      { status: "updated" },
      { removalPolicy: "retain" },
      { downstream: [settingsSecretId] },
      { bindings: [{}] },
      { propsIncomplete: true },
      { adoptionBlocked: "migrated-fqn" },
    ]) {
      apiRow.text = mutateRowJson(originalApiText, mutation);
      expect(await applyDeliveryRetirement(base)).toBeUndefined();
      expect(stage.rowWrites(), JSON.stringify(Object.keys(mutation))).toEqual(
        []
      );
    }
    apiRow.text = originalApiText;

    // Tampered retained settings secret row refuses before any marker write.
    secretRow.text = mutateRowJson(originalSecretText, {
      props: {
        secretId: stage.secrets.database.secretId,
        replication: {
          userManaged: { replicas: [{ location: "europe-west1" }] },
        },
      },
    });
    expect(await applyDeliveryRetirement(base)).toBeUndefined();
    expect(asked).toBe(0);
    expect(stage.rowWrites()).toEqual([]);
    expect(stage.gcpCalls).toEqual([]);
    secretRow.text = originalSecretText;
  });

  test("refuses settings-access on stale policy etag, wrong policy membership, denied authorization, or lease and row drift without mutating GCP or deleting state rows", async () => {
    // 1. Stale policyEtag (database policy etag passed for settings-access).
    const stale = await createSecretDeliveryStage({
      fromStepId: "settings-access",
    });
    const settingsPolicyBefore = structuredClone(stale.secrets.settings.policy);
    let asked = 0;
    expect(
      await applyDeliveryRetirement({
        bindings: stale.bindings,
        accessToken: stale.accessToken,
        request: stale.request,
        generations: stale.generations,
        stepId: "settings-access",
        policyEtag: stale.secrets.database.policy.etag,
        authorize: async () => {
          asked += 1;
          return true;
        },
      })
    ).toBeUndefined();
    expect(asked).toBe(0);
    expect(stale.secrets.settings.policy).toEqual(settingsPolicyBefore);
    expect(stale.gcpCalls.every((call) => call.method === "GET")).toBe(true);
    expect(stale.rowSummary(settingsAccessors.api).status).toBe("deleting");
    expect(stale.rowSummary(settingsAccessors.worker).status).toBe("deleting");

    // 2. Policy membership mismatch (missing worker accessor).
    const mismatch = await createSecretDeliveryStage({
      fromStepId: "settings-access",
    });
    mismatch.secrets.settings.policy.bindings = [
      {
        role: "roles/secretmanager.secretAccessor",
        members: [
          `serviceAccount:${mismatch.target.desired.resources.service_accounts.api}`,
        ],
      },
    ];
    expect(
      await applyDeliveryRetirement({
        bindings: mismatch.bindings,
        accessToken: mismatch.accessToken,
        request: mismatch.request,
        generations: mismatch.generations,
        stepId: "settings-access",
        policyEtag: mismatch.secrets.settings.policy.etag,
        authorize: async () => {
          asked += 1;
          return true;
        },
      })
    ).toBeUndefined();
    expect(asked).toBe(0);
    expect(mismatch.gcpCalls.every((call) => call.method === "GET")).toBe(true);
    expect(mismatch.object(settingsAccessors.api)).toBeDefined();
    expect(mismatch.object(settingsAccessors.worker)).toBeDefined();

    // 3. Authorization denies -> no setIamPolicy, state rows stay deleting.
    const denied = await createSecretDeliveryStage({
      fromStepId: "settings-access",
    });
    expect(
      await applyDeliveryRetirement({
        bindings: denied.bindings,
        accessToken: denied.accessToken,
        request: denied.request,
        generations: denied.generations,
        stepId: "settings-access",
        policyEtag: denied.secrets.settings.policy.etag,
        authorize: async (owned) => {
          asked += 1;
          expect(await owned()).toBe(true);
          return false;
        },
      })
    ).toBeUndefined();
    expect(asked).toBe(1);
    expect(denied.secrets.settings.policy.bindings).toHaveLength(1);
    expect(denied.gcpCalls.every((call) => call.method === "GET")).toBe(true);
    expect(denied.object(settingsAccessors.api)).toBeDefined();
    expect(denied.object(settingsAccessors.worker)).toBeDefined();

    // 4. Lease stolen before authorize resolves -> owned() returns false, no setIamPolicy, rows stay deleting.
    const stolen = await createSecretDeliveryStage({
      fromStepId: "settings-access",
    });
    expect(
      await applyDeliveryRetirement({
        bindings: stolen.bindings,
        accessToken: stolen.accessToken,
        request: stolen.request,
        generations: stolen.generations,
        stepId: "settings-access",
        policyEtag: stolen.secrets.settings.policy.etag,
        authorize: async (owned) => {
          stolen.storage.put(
            `${stolen.prefix}__lease__.json`,
            JSON.stringify({
              token: "other-deploy",
              expiresAt: Date.now() + 60_000,
            })
          );
          expect(await owned()).toBe(false);
          return true;
        },
      })
    ).toBeUndefined();
    expect(stolen.secrets.settings.policy.bindings).toHaveLength(1);
    expect(stolen.gcpCalls.every((call) => call.method === "GET")).toBe(true);
    expect(stolen.rowSummary(settingsAccessors.api).status).toBe("deleting");
    expect(stolen.rowSummary(settingsAccessors.worker).status).toBe("deleting");

    // 5. Surviving settings-secret row drifts while authorizing -> owned() returns false, no setIamPolicy, rows stay deleting.
    const drifted = await createSecretDeliveryStage({
      fromStepId: "settings-access",
    });
    expect(
      await applyDeliveryRetirement({
        bindings: drifted.bindings,
        accessToken: drifted.accessToken,
        request: drifted.request,
        generations: drifted.generations,
        stepId: "settings-access",
        policyEtag: drifted.secrets.settings.policy.etag,
        authorize: async (owned) => {
          drifted.storage.put(
            `${drifted.prefix}${settingsSecretId}.json`,
            drifted.object(settingsSecretId)?.text ?? ""
          );
          expect(await owned()).toBe(false);
          return true;
        },
      })
    ).toBeUndefined();
    expect(drifted.secrets.settings.policy.bindings).toHaveLength(1);
    expect(drifted.gcpCalls.every((call) => call.method === "GET")).toBe(true);
    expect(drifted.rowSummary(settingsAccessors.api).status).toBe("deleting");
    expect(drifted.rowSummary(settingsAccessors.worker).status).toBe(
      "deleting"
    );
  });

  test("database-access retires only database accessors and leaves settings accessors untouched", async () => {
    const primary = await createSecretDeliveryStage({
      prNumber: primaryPr,
      fromStepId: "database-access",
    });
    const beforeSettingsApi = primary.object(settingsAccessors.api);
    const beforeSettingsWorker = primary.object(settingsAccessors.worker);
    const beforeSettingsPolicy = structuredClone(
      primary.secrets.settings.policy
    );

    const result = await applyDeliveryRetirement({
      bindings: primary.bindings,
      accessToken: primary.accessToken,
      request: primary.request,
      generations: primary.generations,
      stepId: "database-access",
      policyEtag: primary.secrets.database.policy.etag,
      authorize: async (owned) => owned(),
    });

    expect(result).toBeDefined();
    expect(primary.object(databaseAccessors.api)).toBeUndefined();
    expect(primary.object(databaseAccessors.worker)).toBeUndefined();
    expect(primary.object(settingsAccessors.api)).toEqual(beforeSettingsApi);
    expect(primary.object(settingsAccessors.worker)).toEqual(
      beforeSettingsWorker
    );
    expect(primary.secrets.settings.policy).toEqual(beforeSettingsPolicy);
    expect(
      primary.gcpCalls.every((call) => call.url.includes("-database:"))
    ).toBe(true);
    expect(primary.currentSibling()).toEqual(primary.siblingSnapshot());
  });
});
