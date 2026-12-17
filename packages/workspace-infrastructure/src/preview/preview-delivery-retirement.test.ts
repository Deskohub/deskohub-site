import { expect, test } from "bun:test";
import {
  previewDeliveryStep,
  previewDeliverySteps,
  previewQueueTopics,
  previewServiceGrantProps,
  previewServiceInvokerLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { applyDeliveryOperation } from "./preview-delivery-operation";
import { applyDeliveryRetirement } from "./preview-delivery-retirement";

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
  const firstEtags = new Map<string, string>([
    ["tasks-worker", grants[previewServiceInvokerLogicalIds["tasks-worker"]]],
    [
      "scheduler-worker",
      grants[previewServiceInvokerLogicalIds["scheduler-worker"]],
    ],
    ["database", stage.foundation.access],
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
