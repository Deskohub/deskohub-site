import { describe, expect, test } from "bun:test";
import { alchemyLabelKeys } from "@alchemy.run/gcp";
import type { PreviewRole } from "@deskohub/workspace-cloud-run/preview-generation";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { PreviewServiceBindings } from "./preview-environment-target";
import { previewInitialServices } from "./preview-initial-services";
import {
  initialServicesFor,
  syntheticReadyService,
} from "./preview-initial-services.test-utils";
import {
  type PreviewServiceChangeInput,
  type PreviewServiceChangePolicy,
  type PreviewServicePin,
  previewServiceChangePolicy,
} from "./preview-service-change-policy";
import {
  firstHead,
  nextHead,
  type SyntheticHead,
  serviceBindingsAt,
  syntheticPin,
  syntheticServiceAt,
} from "./preview-service-change-policy.test-utils";

const prNumber = 1878;
const siblingPr = 1879;
const initial = await initialServicesFor(prNumber);
const roles = initial.map((service) => service.role);
const pin = syntheticPin(prNumber);
const nextEtag = '"CKr5_8sGEJiS4u0B/next"';
const updatedPin = { ...pin, generation: "2", etag: nextEtag };
const operationName =
  "projects/deskohub-workspace-sandbox/locations/europe-west1/operations/0f1e2d3c-4b5a-4968-8776-655443322110";

interface ChangeInput {
  readonly previous?: PreviewServiceBindings;
  readonly next?: PreviewServiceBindings;
  readonly role?: PreviewRole;
  readonly service?: PreviewServicePin;
}

const apiRole: PreviewRole = "api";

const input = (change: ChangeInput = {}): PreviewServiceChangeInput => ({
  previous: serviceBindingsAt(prNumber, firstHead(prNumber)),
  next: serviceBindingsAt(prNumber, nextHead(prNumber)),
  role: apiRole,
  service: pin,
  ...change,
});

const policy = (change: ChangeInput = {}) =>
  Effect.runPromise(previewServiceChangePolicy(input(change)));

const refused = async (change: PreviewServiceChangeInput) =>
  Exit.isFailure(
    await Effect.runPromiseExit(previewServiceChangePolicy(change))
  );

// A computed key makes `Reflect.get` return an untyped value, as an
// untyped caller could pass.
const untypedRole = <T>(value: T): PreviewRole =>
  Reflect.get({ value }, String("value"));
const untypedPin = <T>(value: T): PreviewServicePin =>
  Reflect.get({ value }, String("value"));

const json = <T>(value: T) => JSON.stringify(value);

/** Each role's change, its readbacks before and after, in role order. */
const changes = await Promise.all(
  roles.map(async (role, index) => ({
    role,
    change: await policy({ role }),
    before: await syntheticServiceAt(prNumber, firstHead(prNumber), index, pin),
    after: await syntheticServiceAt(
      prNumber,
      nextHead(prNumber),
      index,
      updatedPin
    ),
  }))
);

const api = () => {
  const [first] = changes;
  if (first === undefined) throw new Error("expected the api change");
  return first;
};

const nextCreate = async (pr = prNumber) =>
  Effect.runPromise(
    previewInitialServices(serviceBindingsAt(pr, nextHead(pr)))
  );

/** Fields an operation answer may add or change. */
interface OperationFields {
  readonly name?: string;
  readonly done?: boolean;
  readonly error?: { readonly code: number };
  readonly response?: { readonly "@type": string; readonly name: string };
}

const operation = (
  change: PreviewServiceChangePolicy,
  extra: OperationFields = {}
) =>
  json({
    name: operationName,
    metadata: {
      "@type": "type.googleapis.com/google.cloud.run.v2.Service",
      name: change.body.name,
    },
    ...extra,
  });

describe("previewServiceChangePolicy", () => {
  test("updates every role in place to the next head", async () => {
    const created = await nextCreate();
    expect(changes.map(({ change }) => change.role)).toEqual(roles);
    for (const [index, { change, before, after }] of changes.entries()) {
      const create = created[index];
      if (create === undefined) throw new Error("expected a create");
      expect(change.logicalId).toBe(create.logicalId);
      expect(change.readUrl).toBe(create.readUrl);
      expect(change.body.labels).toEqual(create.body.labels);
      expect(change.body.traffic).toEqual(create.body.traffic);
      expect(change.body.template).toEqual(create.body.template);
      expect(change.original(json(before))).toBe(true);
      expect(change.updated(json(after))).toEqual(updatedPin);
    }
  });

  test("sends exactly one PATCH of labels, traffic and template under the pinned etag", () => {
    const { change } = api();
    const name =
      "projects/deskohub-workspace-sandbox/locations/europe-west1/services/";
    expect(
      change.readUrl.startsWith(`https://run.googleapis.com/v2/${name}`)
    ).toBe(true);
    expect(change.updateUrl).toBe(
      `${change.readUrl}?updateMask=labels,traffic,template`
    );
    expect(Object.keys(change.body)).toEqual([
      "name",
      "etag",
      "labels",
      "traffic",
      "template",
    ]);
    expect(change.readUrl).toBe(
      `https://run.googleapis.com/v2/${change.body.name}`
    );
    expect(change.body.etag).toBe(pin.etag);
    expect(Object.keys(change)).not.toContain("createUrl");
  });

  test("keeps Alchemy's ownership labels and moves only the head", async () => {
    const { change, before } = api();
    for (const key of Object.values(alchemyLabelKeys)) {
      expect(change.body.labels[key]).toBe(before.labels[key]);
    }
    const [route] = change.body.traffic;
    const [previous] = before.traffic;
    expect(route?.tag).toBe(`c-${nextHead(prNumber).sha.slice(0, 16)}`);
    expect(route?.tag).not.toBe(previous?.tag);
    expect(change.body.template.serviceAccount).toBe(
      before.template.serviceAccount
    );
  });

  test("gives a same-head sibling PR its own change and refuses crossing them", async () => {
    const sibling = await policy({
      previous: serviceBindingsAt(siblingPr, firstHead(prNumber)),
      next: serviceBindingsAt(siblingPr, nextHead(prNumber)),
      service: syntheticPin(siblingPr),
    });
    const { change, before, after } = api();
    expect(sibling.readUrl).not.toBe(change.readUrl);
    expect(sibling.original(json(before))).toBe(false);
    expect(sibling.updated(json(after))).toBeUndefined();
    expect(
      await refused(
        input({ next: serviceBindingsAt(siblingPr, nextHead(prNumber)) })
      )
    ).toBe(true);
  });

  test("refuses a previous approval that is not the PR's other head", async () => {
    const previous = serviceBindingsAt(prNumber, firstHead(prNumber));
    const next = serviceBindingsAt(prNumber, nextHead(prNumber));
    const sameHead: SyntheticHead = {
      ...firstHead(prNumber),
      deploymentId: nextHead(prNumber).deploymentId,
    };
    const sameTag: SyntheticHead = {
      ...nextHead(prNumber),
      sha: `${firstHead(prNumber).sha.slice(0, 16)}${"c".repeat(24)}`,
    };
    const sameDeployment: SyntheticHead = {
      ...nextHead(prNumber),
      deploymentId: firstHead(prNumber).deploymentId,
    };
    const wrong: ReadonlyArray<ChangeInput> = [
      { next: previous },
      { next: serviceBindingsAt(prNumber, sameHead) },
      { next: serviceBindingsAt(prNumber, sameTag) },
      { next: serviceBindingsAt(prNumber, sameDeployment) },
      {
        previous: {
          ...previous,
          approval: { ...previous.approval, head_ref: "feat/other" },
        },
      },
      {
        previous: {
          ...previous,
          rollout: { ...previous.rollout, deployment_id: "dpl_other" },
        },
      },
      {
        previous: {
          ...previous,
          database: { ...previous.database, version: "2" },
        },
        next: { ...next, database: { ...next.database, version: "2" } },
      },
      {
        next: {
          ...next,
          database: { ...next.database, endpoint: "f".repeat(64) },
        },
      },
      { role: untypedRole("frontend") },
    ];
    for (const change of wrong) {
      expect(await refused(input(change))).toBe(true);
    }
  });

  test("refuses a malformed live service pin", async () => {
    const pins = [
      { ...pin, generation: "0" },
      { ...pin, generation: "01" },
      { ...pin, generation: "-1" },
      untypedPin({ ...pin, generation: 1 }),
      { ...pin, generation: "1".repeat(19) },
      { ...pin, uid: "not-a-uid" },
      { ...pin, createTime: "yesterday" },
      { ...pin, etag: "" },
      untypedPin({ ...pin, allowMissing: true }),
      untypedPin({ uid: pin.uid, createTime: pin.createTime, generation: "1" }),
    ];
    for (const service of pins) {
      expect(await refused(input({ service }))).toBe(true);
    }
  });

  test("accepts the original only at its pinned state on the previous head", () => {
    const { change, before, after } = api();
    const drifted: ReadonlyArray<object> = [
      { ...before, etag: nextEtag },
      { ...before, uid: "0b1c2d3e-4f5a-4b6c-8d7e-8f9a0b1c2d3e" },
      { ...before, createTime: "2026-12-16T09:14:43Z" },
      { ...before, generation: "2", observedGeneration: "2" },
      { ...before, observedGeneration: "0" },
      { ...before, reconciling: true },
      {
        ...before,
        terminalCondition: { type: "Ready", state: "CONDITION_FAILED" },
      },
      { ...before, annotations: { "run.googleapis.com/ingress": "all" } },
      { ...before, vpcAccess: { egress: "ALL_TRAFFIC" } },
      { ...after, generation: "1", observedGeneration: "1", etag: pin.etag },
    ];
    for (const service of drifted) {
      expect(change.original(json(service))).toBe(false);
    }
    const { etag: _, ...withoutEtag } = before;
    expect(change.original(json(withoutEtag))).toBe(false);
  });

  test("accepts the update only at the adjacent generation under a new etag", () => {
    const { change, before, after } = api();
    const drifted: ReadonlyArray<object> = [
      { ...after, etag: pin.etag },
      { ...after, generation: "1", observedGeneration: "1" },
      { ...after, generation: "3", observedGeneration: "3" },
      { ...after, observedGeneration: "1" },
      { ...after, uid: "0b1c2d3e-4f5a-4b6c-8d7e-8f9a0b1c2d3e" },
      { ...after, createTime: "2026-12-17T09:14:42Z" },
      { ...after, extra: true },
      { ...before, generation: "2", observedGeneration: "2", etag: nextEtag },
    ];
    for (const service of drifted) {
      expect(change.updated(json(service))).toBeUndefined();
    }
    expect(change.updated("not json")).toBeUndefined();
  });

  test("checks only this service's operation, waiting or done", () => {
    const { change } = api();
    const done = {
      done: true,
      response: JSON.parse(operation(change)).metadata,
    };
    expect(change.operation(operation(change))).toEqual({
      name: operationName,
      url: `https://run.googleapis.com/v2/${operationName}`,
      done: false,
    });
    expect(change.operation(operation(change, done), operationName)?.done).toBe(
      true
    );
    const foreign = changes[1]?.change;
    if (foreign === undefined) throw new Error("expected a second role");
    const wrong = [
      operation(change, { done: true }),
      operation(change, {
        ...done,
        response: { ...done.response, uid: "another-uid" },
      }),
      operation(change, {
        ...done,
        response: { ...done.response, createTime: "2025-01-01T00:00:00.000Z" },
      }),
      operation(change, {
        ...done,
        response: { ...done.response, generation: "3000" },
      }),
      operation(change, {
        ...done,
        response: { ...done.response, observedGeneration: "3000" },
      }),
      operation(foreign),
      operation(change, { done: true, error: { code: 9 } }),
      operation(change, { response: done.response }),
      operation(change, { name: `${operationName}0` }),
    ];
    for (const text of wrong) {
      expect(change.operation(text)).toBeUndefined();
    }
    expect(
      change.operation(
        operation(change),
        operationName.replace("0f1e2d3c", "1f1e2d3c")
      )
    ).toBeUndefined();
  });

  test("leaves the first rollout's generation-1 create contract unchanged", async () => {
    const [service] = initial;
    if (service === undefined) throw new Error("expected a service");
    const ready = syntheticReadyService(service);
    expect(service.identity(json(ready))).toBeDefined();
    expect(
      service.identity(
        json({ ...ready, generation: "2", observedGeneration: "2" })
      )
    ).toBeUndefined();
    const { etag: _, ...withoutEtag } = ready;
    expect(service.identity(json(withoutEtag))).toBe(
      service.identity(json(ready))
    );
    expect(Object.keys(service.body)).toEqual([
      "labels",
      "invokerIamDisabled",
      "scaling",
      "traffic",
      "template",
    ]);
    expect(
      await Effect.runPromiseExit(
        previewInitialServices(serviceBindingsAt(prNumber, nextHead(prNumber)))
      ).then(Exit.isSuccess)
    ).toBe(true);
  });
});
