// The updated retirement stores run on Alchemy's real bucket state over a
// synthetic Cloud Storage stage. Each stage is the one a completed service
// update leaves: the three service rows `updated`, every other row
// `created`.

import { describe, expect, test } from "bun:test";
import {
  previewAccountLogicalIds,
  previewAdmissionGrants,
  previewClosedServiceLogicalIds,
  previewDeliverySteps,
  previewFoundationLogicalIds,
  previewPublishingGrants,
  previewQueueLogicalIds,
  previewQueueTopics,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type {
  DeletingResourceState,
  ResourceState,
} from "alchemy/State/ResourceState";
import type { StateService, StateStoreError } from "alchemy/State/State";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import type { PreviewQueueTopic } from "./preview-environment-queues";
import {
  previewGrantRetirementStateFailures as failures,
  makePreviewDeliveryRetirementState,
  makePreviewGrantRetirementState,
  makePreviewQueueRemovalState,
  makeUpdatedDeliveryRetirementState,
  makeUpdatedGrantRetirementState,
  makeUpdatedQueueRemovalState,
  type PreviewDeliveryRetirementStateOptions,
  type PreviewGrantRetirementChecks,
  type PreviewGrantRetirementStateOptions,
  type PreviewQueueRemovalStateOptions,
  postDrainLogicalIds,
} from "./preview-grant-retirement-state";
import {
  type SyntheticStorage,
  syntheticStorage,
  syntheticToken,
} from "./preview-registry-state.test-utils";
import {
  bucket,
  expectConfined,
  failureOf,
  finished,
  planRows,
  prNumber,
  type Rows,
  rowDeletes,
  rowKeyOf,
  rowOf,
  rowRequest,
  rowUploads,
  rowValue,
  stageRequest,
  untyped,
} from "./preview-retirement-state.test-utils";
import type { StageAccess } from "./preview-stage-objects";

type Store = StateService & PreviewGrantRetirementChecks;
type Fixed = keyof StageAccess | "generations";
type Generations = Readonly<Record<string, string>>;

/** Opens one store with `generations` and `extra` options, untyped JSON. */
type Open = (
  access: StageAccess,
  generations: Generations,
  extra: string
) => Effect.Effect<
  Store,
  StateStoreError,
  Scope.Scope | SecureRandom.SecureRandom
>;

/** A pre-update factory and its updated counterpart, with the same options. */
interface Stores {
  readonly current: Open;
  readonly updated: Open;
  /** Whether the factory refuses any option it does not name. */
  readonly strict: boolean;
}

/** Options outside their declared type, as a corrupted caller could send. */
const extraOptions = (extra: string) => untyped<Record<never, never>>(extra);

const grantStores = (
  options: Omit<PreviewGrantRetirementStateOptions, Fixed>
): Stores => ({
  current: (access, generations, extra) =>
    makePreviewGrantRetirementState({
      ...access,
      ...options,
      generations,
      ...extraOptions(extra),
    }),
  updated: (access, generations, extra) =>
    makeUpdatedGrantRetirementState({
      ...access,
      ...options,
      generations,
      ...extraOptions(extra),
    }),
  strict: false,
});

const queueStores = (
  options: Omit<PreviewQueueRemovalStateOptions, Fixed>
): Stores => ({
  current: (access, generations, extra) =>
    makePreviewQueueRemovalState({
      ...access,
      ...options,
      generations,
      ...extraOptions(extra),
    }),
  updated: (access, generations, extra) =>
    makeUpdatedQueueRemovalState({
      ...access,
      ...options,
      generations,
      ...extraOptions(extra),
    }),
  strict: false,
});

const deliveryStores = (
  options: Omit<PreviewDeliveryRetirementStateOptions, Fixed>
): Stores => ({
  current: (access, generations, extra) =>
    makePreviewDeliveryRetirementState({
      ...access,
      ...options,
      generations,
      ...extraOptions(extra),
    }),
  updated: (access, generations, extra) =>
    makeUpdatedDeliveryRetirementState({
      ...access,
      ...options,
      generations,
      ...extraOptions(extra),
    }),
  strict: true,
});

const serviceIds: ReadonlyArray<string> = Object.values(
  previewServiceLogicalIds
);
const isService = (id: string) => serviceIds.includes(id);

// Every declared parent edge among the stages these stores retire.
const declaredParents = new Map<string, ReadonlyArray<string>>([
  ...Object.values(previewAdmissionGrants).map(
    ({ logicalId, parents }) => [logicalId, parents] as const
  ),
  ...previewPublishingGrants.map(
    ({ logicalId, topic, account }) =>
      [
        logicalId,
        [previewQueueLogicalIds[topic], previewAccountLogicalIds[account]],
      ] as const
  ),
  ...previewDeliverySteps.flatMap(({ rows }) =>
    rows.map(({ logicalId, parents }) => [logicalId, parents] as const)
  ),
]);

/** Each row's dependents among `ids`, from the declared parents. */
const downstreamIn = (ids: ReadonlyArray<string>, id: string) =>
  ids.filter((candidate) => declaredParents.get(candidate)?.includes(id));

/** A service row as a completed Alchemy update leaves it. */
const updatedServiceRow = (
  id: string,
  downstream: ReadonlyArray<string>
): ResourceState => ({
  ...rowValue(id, downstream),
  status: "updated",
  resourceType: "GCP.Run.Service",
  props: { note: id, revision: "synthetic-updated" },
  attr: { note: id, revision: "synthetic-updated" },
});

/** The stage after a completed update: services `updated`, all else `created`. */
const updatedRow = (id: string, ids: ReadonlyArray<string>): ResourceState =>
  isService(id)
    ? updatedServiceRow(id, downstreamIn(ids, id))
    : rowValue(id, downstreamIn(ids, id));

type RowAt = (id: string, ids: ReadonlyArray<string>) => unknown;

const seed = (
  storage: SyntheticStorage,
  ids: ReadonlyArray<string>,
  rowAt: RowAt = updatedRow
) =>
  Object.fromEntries(
    ids.map((id) => [
      id,
      storage.put(rowKeyOf(id), JSON.stringify(rowAt(id, ids))).generation,
    ])
  );

/** The generation `storage` holds for `id`'s row. */
const storedGeneration = (storage: SyntheticStorage, id: string) => {
  const object = storage.objects.get(rowKeyOf(id));
  if (!object) throw new Error(`missing row ${id}`);
  return object.generation;
};

const run = <A>(
  open: Open,
  storage: SyntheticStorage,
  generations: Generations,
  body: (state: Store) => Effect.Effect<A, StateStoreError>,
  extra = "{}"
) =>
  Effect.gen(function* () {
    const state = yield* open(
      {
        prNumber,
        accessToken: Redacted.make(syntheticToken),
        request: storage.request,
      },
      generations,
      extra
    );
    return yield* body(state);
  }).pipe(
    Effect.scoped,
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.runPromiseExit
  );

/** Alchemy's noop commit: `parent` without the retired `edges`. */
const dropEdges = (
  state: StateService,
  rows: Rows,
  parent: string,
  edges: ReadonlyArray<string>
) => {
  const row = rowOf(rows, parent);
  return state.set({
    ...rowRequest(parent),
    value: {
      ...row,
      downstream: row.downstream.filter((edge) => !edges.includes(edge)),
    },
  });
};

/** Alchemy's garbage collection checkpoint of a standing row. */
const markDeleting = (state: StateService, rows: Rows, id: string) => {
  const row = rowOf(rows, id);
  if (row.status !== "created" && row.status !== "updated") {
    throw new Error(`unexpected status for ${id}`);
  }
  const { status: _, ...rest } = row;
  const value: DeletingResourceState = { ...rest, status: "deleting" };
  return state.set({ ...rowRequest(id), value });
};

/** The parents of `retired` among `ids` and the edges each drops. */
const removalsOf = (
  ids: ReadonlyArray<string>,
  retired: ReadonlyArray<string>
) => {
  const removals = new Map<string, Array<string>>();
  for (const id of retired) {
    for (const parent of declaredParents.get(id) ?? []) {
      if (!ids.includes(parent) || retired.includes(parent)) continue;
      removals.set(parent, [...(removals.get(parent) ?? []), id]);
    }
  }
  return removals;
};

interface Retiring {
  readonly ids: ReadonlyArray<string>;
  readonly retired: ReadonlyArray<string>;
}

/**
 * Seeds the updated stage, then plans, drops the edges, marks, confirms
 * and deletes as Alchemy's Apply does, checking each answer.
 */
const retire = async (open: Open, { ids, retired }: Retiring) => {
  const storage = syntheticStorage(bucket);
  const generations = seed(storage, ids);
  const removals = removalsOf(ids, retired);
  const exit = await run(open, storage, generations, (state) =>
    Effect.gen(function* () {
      const rows = yield* planRows(state, ids);
      const before = yield* state.ownsRemoval();
      for (const [parent, edges] of removals) {
        yield* dropEdges(state, rows, parent, edges);
      }
      for (const id of retired) yield* markDeleting(state, rows, id);
      const owned = yield* state.ownsRemoval();
      const early = state.confirmed();
      const released = yield* state.confirmRemoval();
      for (const id of retired) yield* state.delete(rowRequest(id));
      return { rows, before, owned, early, released };
    })
  );
  const value = finished(exit);
  expect(value.before).toBe(false);
  expect(value.owned).toBe(true);
  expect(value.early).toBeUndefined();
  expect(value.released).toBe(true);
  // Each changed row was written exactly once, at its receipt generation.
  for (const id of [...removals.keys(), ...retired]) {
    expect(rowUploads(storage.calls, id)).toEqual([generations[id] ?? null]);
  }
  for (const id of ids.filter(
    (id) => !removals.has(id) && !retired.includes(id)
  )) {
    expect(rowUploads(storage.calls, id)).toEqual([]);
  }
  expect(rowDeletes(storage.calls)).toHaveLength(retired.length);
  expectConfined(storage.calls, ids);
  const survivors = ids.filter((id) => !retired.includes(id));
  const stored = (id: string) => {
    const object = storage.objects.get(rowKeyOf(id));
    return object && { ...object, value: JSON.parse(object.text) };
  };
  for (const id of retired) expect(stored(id)).toBeUndefined();
  for (const id of survivors) {
    const row = stored(id);
    const planned = rowOf(value.rows, id);
    // A surviving service keeps `updated`; only its declared edges leave.
    expect(row?.value.status).toBe(isService(id) ? "updated" : "created");
    expect(row?.value.downstream).toEqual(
      planned.downstream.filter(
        (edge) => !(removals.get(id) ?? []).includes(edge)
      )
    );
  }
  return { storage, generations, survivors, removals };
};

/** A store that confirmed after `retire` reports every survivor. */
const confirmedAfter = async (open: Open, { ids, retired }: Retiring) => {
  const storage = syntheticStorage(bucket);
  const generations = seed(storage, ids);
  const removals = removalsOf(ids, retired);
  const confirmed = finished(
    await run(open, storage, generations, (state) =>
      Effect.gen(function* () {
        const rows = yield* planRows(state, ids);
        for (const [parent, edges] of removals) {
          yield* dropEdges(state, rows, parent, edges);
        }
        for (const id of retired) yield* markDeleting(state, rows, id);
        yield* state.confirmRemoval();
        for (const id of retired) yield* state.delete(rowRequest(id));
        return state.confirmed();
      })
    )
  );
  expect(confirmed).toEqual(
    Object.fromEntries(
      ids
        .filter((id) => !retired.includes(id))
        .map((id) => [id, storedGeneration(storage, id)])
    )
  );
  // Unchanged rows stay at their receipt generation.
  for (const id of ids.filter(
    (id) => !retired.includes(id) && !removals.has(id)
  )) {
    expect(confirmed?.[id]).toBe(generations[id]);
  }
};

const closedResources = [
  ...previewFoundationLogicalIds,
  ...previewClosedServiceLogicalIds,
];

const grantsOf = (topics: ReadonlyArray<PreviewQueueTopic>) =>
  previewPublishingGrants
    .filter(({ topic }) => topics.includes(topic))
    .map(({ logicalId }) => logicalId);

const all = [...previewQueueTopics];
const suffixes = all.map((_, index) => all.slice(index));

const admissionStage = (action: "api" | "frontend"): Retiring => ({
  ids: [
    ...closedResources,
    ...grantsOf(all),
    previewAdmissionGrants.api.logicalId,
    ...(action === "frontend"
      ? [previewAdmissionGrants.frontend.logicalId]
      : []),
  ],
  retired: [previewAdmissionGrants[action].logicalId],
});

const publishingStage = (
  publishing: ReadonlyArray<PreviewQueueTopic>
): Retiring => {
  const [retiring] = publishing;
  if (!retiring) throw new Error("no publisher");
  return {
    ids: [...closedResources, ...grantsOf(publishing)],
    retired: grantsOf([retiring]),
  };
};

const queueStage = (remaining: ReadonlyArray<PreviewQueueTopic>) => {
  const [removing] = remaining;
  if (!removing) throw new Error("no queue");
  return {
    ids: postDrainLogicalIds(remaining),
    retired: [previewQueueLogicalIds[removing]],
  };
};

type Step = (typeof previewDeliverySteps)[number];
const deliveryStage = (step: Step): Retiring => ({
  ids: previewDeliverySteps
    .slice(previewDeliverySteps.indexOf(step))
    .flatMap(({ rows }) => rows.map(({ logicalId }) => logicalId)),
  retired: step.rows.map(({ logicalId }) => logicalId),
});

describe("retiring grants from an updated stage", () => {
  for (const action of ["frontend", "api"] as const) {
    test(`retires the ${action} admission grant`, async () => {
      const stage = admissionStage(action);
      const { updated } = grantStores({ publishing: all, action });
      const { removals } = await retire(updated, stage);
      // The API grant's retirement drops its edge from the updated API.
      expect(removals.has(previewServiceLogicalIds.api)).toBe(action === "api");
      await confirmedAfter(updated, stage);
    });
  }

  for (const publishing of suffixes) {
    test(`retires the publishers of ${publishing[0]}`, async () => {
      const stage = publishingStage(publishing);
      const { updated } = grantStores({ publishing, action: "queue" });
      await retire(updated, stage);
      await confirmedAfter(updated, stage);
    });
  }
});

describe("removing a queue from an updated stage", () => {
  for (const remaining of suffixes) {
    test(`removes ${remaining[0]}`, async () => {
      const stage = queueStage(remaining);
      const { updated } = queueStores({ remaining });
      const { removals } = await retire(updated, stage);
      expect(removals.size).toBe(0);
      await confirmedAfter(updated, stage);
    });
  }
});

describe("retiring delivery from an updated stage", () => {
  test("covers steps with retiring, surviving and no services", () => {
    const kinds = previewDeliverySteps.map((step) => {
      const { ids, retired } = deliveryStage(step);
      return {
        retiring: retired.some(isService),
        surviving: ids.some((id) => isService(id) && !retired.includes(id)),
      };
    });
    expect(kinds.filter((kind) => kind.retiring)).toHaveLength(3);
    expect(kinds.some((kind) => !kind.retiring && kind.surviving)).toBe(true);
    expect(kinds.some((kind) => !kind.retiring && !kind.surviving)).toBe(true);
  });

  for (const step of previewDeliverySteps) {
    test(`${step.id} retires ${step.rows.map(({ logicalId }) => logicalId).join(", ")}`, async () => {
      const stage = deliveryStage(step);
      const { updated } = deliveryStores({ stepId: step.id });
      await retire(updated, stage);
      await confirmedAfter(updated, stage);
    });
  }
});

interface Family extends Stores {
  readonly name: string;
  readonly stage: Retiring;
}

const step = (id: string) => {
  const found = previewDeliverySteps.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`missing step ${id}`);
  return found;
};

const families: ReadonlyArray<Family> = [
  {
    name: "api grant",
    ...grantStores({ publishing: all, action: "api" }),
    stage: admissionStage("api"),
  },
  {
    name: "publishers",
    ...grantStores({ publishing: all, action: "queue" }),
    stage: publishingStage(all),
  },
  {
    name: "queue",
    ...queueStores({ remaining: all.slice(-1) }),
    stage: queueStage(all.slice(-1)),
  },
  {
    name: "worker invoker",
    ...deliveryStores({ stepId: "tasks-worker-invoker" }),
    stage: deliveryStage(step("tasks-worker-invoker")),
  },
  {
    name: "tasks worker service",
    ...deliveryStores({ stepId: "tasks-worker-service" }),
    stage: deliveryStage(step("tasks-worker-service")),
  },
  {
    name: "api service",
    ...deliveryStores({ stepId: "api-service" }),
    stage: deliveryStage(step("api-service")),
  },
];

/** Plans the stage seeded by `rowAt`; returns the plan's exit and storage. */
const planStage = async (
  open: Open,
  family: Family,
  rowAt: RowAt,
  extra = "{}"
) => {
  const storage = syntheticStorage(bucket);
  const generations = seed(storage, family.stage.ids, rowAt);
  const exit = await run(
    open,
    storage,
    generations,
    (state) =>
      Effect.gen(function* () {
        const planned = yield* Effect.exit(planRows(state, family.stage.ids));
        return {
          planned,
          owns: yield* state.ownsRemoval(),
          confirm: yield* state.confirmRemoval(),
          confirmed: state.confirmed(),
        };
      }),
    extra
  );
  return { exit, storage };
};

const expectRefusedPlan = (
  result: Awaited<ReturnType<typeof planStage>>,
  message: string = failures.malformed
) => {
  const value = finished(result.exit);
  expect(failureOf(value.planned).message).toBe(message);
  expect(value.owns).toBe(false);
  expect(value.confirm).toBe(false);
  expect(value.confirmed).toBeUndefined();
  // Only the lease may be written or released: no row changes.
  expect(
    result.storage.calls.filter(
      (call) =>
        (call.method === "POST" || call.method === "DELETE") &&
        !(
          call.url.searchParams.get("name") ??
          decodeURIComponent(call.url.pathname)
        ).endsWith("__lease__.json")
    )
  ).toEqual([]);
};

/** The service rows a family's stage reads. */
const servicesOf = (family: Family) => family.stage.ids.filter(isService);

describe("updated retirement refusals", () => {
  for (const family of families) {
    describe(family.name, () => {
      test("the stage holds at least one service row", () => {
        expect(servicesOf(family).length).toBeGreaterThan(0);
      });

      test("the current factory refuses the updated stage", async () => {
        expectRefusedPlan(await planStage(family.current, family, updatedRow));
      });

      test("the current factory ignores mode-like options", async () => {
        const extra = JSON.stringify({
          mode: "updated",
          updated: true,
          status: "updated",
        });
        const result = await planStage(
          family.current,
          family,
          updatedRow,
          extra
        );
        if (family.strict) {
          // Delivery refuses any other option before a request.
          expect(failureOf(result.exit).message).toBe(failures.scope);
          expect(result.storage.calls).toEqual([]);
          return;
        }
        // The grant and queue stores still read every service as `created`.
        expectRefusedPlan(result);
      });

      test("the updated factory refuses a created service", async () => {
        const [service] = servicesOf(family);
        expectRefusedPlan(
          await planStage(family.updated, family, (id, ids) =>
            id === service
              ? rowValue(id, downstreamIn(ids, id))
              : updatedRow(id, ids)
          )
        );
      });

      const variants: ReadonlyArray<
        readonly [string, (row: ResourceState) => object]
      > = [
        ["an old value", (row) => ({ ...row, old: { props: {}, attr: {} } })],
        ["an adopting marker", (row) => ({ ...row, adopting: true })],
        ["an adoption block", (row) => ({ ...row, adoptionBlocked: true })],
        ["incomplete props", (row) => ({ ...row, propsIncomplete: true })],
        ["the retain policy", (row) => ({ ...row, removalPolicy: "retain" })],
        [
          "another resource type",
          (row) => ({ ...row, resourceType: "GCP.Run.Job" }),
        ],
        ["a pending status", (row) => ({ ...row, status: "updating" })],
      ];
      for (const [name, change] of variants) {
        for (const service of servicesOf(family)) {
          test(`the updated factory refuses ${service} with ${name}`, async () => {
            expectRefusedPlan(
              await planStage(family.updated, family, (id, ids) =>
                id === service
                  ? change(updatedRow(id, ids))
                  : updatedRow(id, ids)
              )
            );
          });
        }
      }

      test("the updated factory refuses any other updated row", async () => {
        const other = family.stage.ids.find((id) => !isService(id));
        if (!other) throw new Error("no other row");
        expectRefusedPlan(
          await planStage(family.updated, family, (id, ids) =>
            id === other
              ? { ...rowValue(id, downstreamIn(ids, id)), status: "updated" }
              : updatedRow(id, ids)
          )
        );
      });

      test("the updated factory closes on a service row that moved", async () => {
        const storage = syntheticStorage(bucket);
        const { ids } = family.stage;
        const generations = seed(storage, ids);
        const [service] = servicesOf(family);
        if (!service) throw new Error("no service");
        const value = finished(
          await run(family.updated, storage, generations, (state) =>
            Effect.gen(function* () {
              yield* planRows(state, ids);
              // The same value, rewritten outside this deploy.
              const key = rowKeyOf(service);
              const object = storage.objects.get(key);
              if (!object) throw new Error("missing row");
              storage.put(key, object.text);
              return {
                listed: yield* Effect.exit(state.list(stageRequest)),
                owns: yield* state.ownsRemoval(),
                confirmed: state.confirmed(),
              };
            })
          )
        );
        expect(failureOf(value.listed).message).toBe(failures.changing);
        expect(value.owns).toBe(false);
        expect(value.confirmed).toBeUndefined();
      });
    });
  }

  test("an updated retained service may not change its status", async () => {
    const family = families[0];
    if (!family) throw new Error("no family");
    const storage = syntheticStorage(bucket);
    const { ids } = family.stage;
    const generations = seed(storage, ids);
    const api = previewServiceLogicalIds.api;
    const value = finished(
      await run(family.updated, storage, generations, (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(state, ids);
          const row = rowOf(rows, api);
          const write = yield* Effect.exit(
            state.set({
              ...rowRequest(api),
              value: untyped<ResourceState>(
                JSON.stringify({
                  ...row,
                  status: "created",
                  downstream: row.downstream.filter(
                    (edge) => edge !== previewAdmissionGrants.api.logicalId
                  ),
                })
              ),
            })
          );
          return { write, confirmed: state.confirmed() };
        })
      )
    );
    expect(failureOf(value.write).message).toBe(failures.scope);
    expect(value.confirmed).toBeUndefined();
    expect(rowUploads(storage.calls, api)).toEqual([]);
  });

  test("a retiring service is marked deleting only from updated", async () => {
    const family = families.find(({ name }) => name === "api service");
    if (!family) throw new Error("no family");
    const storage = syntheticStorage(bucket);
    const { ids } = family.stage;
    const generations = seed(storage, ids);
    const api = previewServiceLogicalIds.api;
    const value = finished(
      await run(family.updated, storage, generations, (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(state, ids);
          const row = rowOf(rows, api);
          const write = yield* Effect.exit(
            state.set({
              ...rowRequest(api),
              value: untyped<ResourceState>(
                JSON.stringify({
                  ...row,
                  status: "deleting",
                  removalPolicy: "retain",
                })
              ),
            })
          );
          return { write, confirmed: state.confirmed() };
        })
      )
    );
    expect(failureOf(value.write).message).toBe(failures.scope);
    expect(value.confirmed).toBeUndefined();
    expect(rowUploads(storage.calls, api)).toEqual([]);
  });

  test("the updated factories refuse what the current ones refuse", async () => {
    const storage = syntheticStorage(bucket);
    const refusals = await Promise.all([
      run(
        deliveryStores({ stepId: "nope" }).updated,
        storage,
        {},
        () => Effect.void
      ),
      run(
        deliveryStores({ stepId: "api-service" }).updated,
        storage,
        {},
        () => Effect.void,
        JSON.stringify({ mode: "updated" })
      ),
      run(
        queueStores({ remaining: [] }).updated,
        storage,
        {},
        () => Effect.void
      ),
      run(
        grantStores({ publishing: [], action: "queue" }).updated,
        storage,
        {},
        () => Effect.void
      ),
      run(
        grantStores({ publishing: all, action: "api" }).updated,
        storage,
        { extra: "1" },
        () => Effect.void
      ),
    ]);
    for (const exit of refusals) {
      expect(failureOf(exit).message).toBe(failures.scope);
    }
    expect(storage.calls).toEqual([]);
  });
});
