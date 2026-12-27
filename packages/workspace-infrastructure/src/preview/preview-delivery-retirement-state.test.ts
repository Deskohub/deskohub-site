import { describe, expect, test } from "bun:test";
import {
  previewAccountLogicalIds,
  previewDeliverySteps,
  previewQueueLogicalIds,
  previewQueueTopics,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type { ResourceState } from "alchemy/State/ResourceState";
import type { StateService, StateStoreError } from "alchemy/State/State";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import {
  previewGrantRetirementStateFailures as failures,
  makePreviewDeliveryRetirementState,
  makePreviewGrantRetirementState,
  makePreviewQueueRemovalState,
  type PreviewDeliveryRetirementStateOptions,
  type PreviewGrantRetirementChecks,
  type PreviewGrantRetirementStateOptions,
  type PreviewQueueRemovalStateOptions,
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
  leaseKey,
  planRows,
  prefixOf,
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
  withStatus,
} from "./preview-retirement-state.test-utils";

type Step = (typeof previewDeliverySteps)[number];

const stepOf = (id: string): Step => {
  const step = previewDeliverySteps.find((candidate) => candidate.id === id);
  if (!step) throw new Error(`missing step ${id}`);
  return step;
};

/** The receipt's logical IDs while `step` and every later step remain. */
const receiptIds = (step: Step) =>
  previewDeliverySteps
    .slice(previewDeliverySteps.indexOf(step))
    .flatMap(({ rows }) => rows.map(({ logicalId }) => logicalId));

/** Each row's dependents among `ids`, from the declared parents. */
const downstreamIn = (ids: ReadonlyArray<string>, id: string) =>
  previewDeliverySteps
    .flatMap(({ rows }) => rows)
    .filter(
      ({ logicalId, parents }) =>
        ids.includes(logicalId) && parents.includes(id)
    )
    .map(({ logicalId }) => logicalId);

/** The parents `step` changes and the edges each drops. */
const removalsOf = (step: Step) => {
  const removals = new Map<string, Array<string>>();
  for (const { logicalId, parents } of step.rows) {
    for (const parent of parents) {
      removals.set(parent, [...(removals.get(parent) ?? []), logicalId]);
    }
  }
  return removals;
};

/** A queue row, gone before the first delivery step. */
const leftoverQueue = previewQueueLogicalIds["workspace-cache-invalidation"];

const retiredOf = (step: Step) => step.rows.map(({ logicalId }) => logicalId);

const seed = (
  storage: SyntheticStorage,
  step: Step,
  pr = prNumber,
  rowAt: (id: string, ids: ReadonlyArray<string>) => ResourceState = (
    id,
    ids
  ) => rowValue(id, downstreamIn(ids, id))
) => {
  const ids = receiptIds(step);
  return Object.fromEntries(
    ids.map((id) => [
      id,
      storage.put(rowKeyOf(id, pr), JSON.stringify(rowAt(id, ids))).generation,
    ])
  );
};

type Store = StateService & PreviewGrantRetirementChecks;

const run = <A>(
  storage: SyntheticStorage,
  body: (state: Store) => Effect.Effect<A, StateStoreError>,
  options: Partial<PreviewDeliveryRetirementStateOptions>
) =>
  Effect.gen(function* () {
    const state = yield* makePreviewDeliveryRetirementState({
      prNumber,
      accessToken: Redacted.make(syntheticToken),
      request: storage.request,
      generations: {},
      stepId: "",
      ...options,
    });
    return yield* body(state);
  }).pipe(
    Effect.scoped,
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.runPromiseExit
  );

/** Alchemy's noop commit of `parent` without the retired `edges`. */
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

const markDeleting = (state: StateService, rows: Rows, id: string) =>
  state.set({
    ...rowRequest(id),
    value: withStatus(rowOf(rows, id), "deleting"),
  });

/** Every parent update of `step`, then every marker, as Alchemy's Apply. */
const applyStep = (state: StateService, rows: Rows, step: Step) =>
  Effect.gen(function* () {
    for (const [parent, edges] of removalsOf(step)) {
      yield* dropEdges(state, rows, parent, edges);
    }
    for (const id of retiredOf(step)) yield* markDeleting(state, rows, id);
  });

/** Runs `body` after planning every receipt row of `step`'s stage. */
const planned = <A>(
  stepId: string,
  body: (
    state: Store,
    rows: Rows,
    storage: SyntheticStorage
  ) => Effect.Effect<A, StateStoreError>,
  {
    storage = syntheticStorage(bucket),
    rowAt,
  }: {
    storage?: SyntheticStorage;
    rowAt?: (id: string, ids: ReadonlyArray<string>) => ResourceState;
  } = {}
) => {
  const step = stepOf(stepId);
  const receipt = seed(storage, step, prNumber, rowAt);
  return run(
    storage,
    (state) =>
      planRows(state, receiptIds(step)).pipe(
        Effect.flatMap((rows) => body(state, rows, storage))
      ),
    { generations: receipt, stepId }
  ).then((exit) => ({ value: finished(exit), storage, receipt }));
};

/** After any refusal: nothing more is written, deleted or confirmed. */
const closedAfter = (state: Store, rows: Rows, id: string) =>
  Effect.gen(function* () {
    const write = yield* Effect.exit(markDeleting(state, rows, id));
    return {
      write,
      owns: yield* Effect.exit(state.ownsRemoval()),
      confirm: yield* Effect.exit(state.confirmRemoval()),
      confirmed: state.confirmed(),
    };
  });

const expectClosed = (
  after: Effect.Success<ReturnType<typeof closedAfter>>
) => {
  expect(failureOf(after.write).message).toBe(failures.closed);
  expect(after.owns).toEqual(Exit.succeed(false));
  expect(after.confirm).toEqual(Exit.succeed(false));
  expect(after.confirmed).toBeUndefined();
};

const rowUploadsOnly = (storage: SyntheticStorage) =>
  storage.calls.filter(
    (call) =>
      call.method === "POST" && call.url.searchParams.get("name") !== leaseKey
  );

describe("retiring one delivery step", () => {
  test("covers each stage size from every delivery row to the last one", () => {
    expect(previewDeliverySteps.map((step) => receiptIds(step).length)).toEqual(
      [19, 18, 17, 16, 15, 14, 12, 11, 9, 8, 5, 4, 3, 2, 1]
    );
    expect(previewDeliverySteps.map((step) => step.id)).toEqual([
      "tasks-worker-invoker",
      "scheduler-worker-invoker",
      "tasks-worker-service",
      "scheduler-worker-service",
      "api-service",
      "database-access",
      "database-secret",
      "settings-access",
      "settings-secret",
      "tasks-invocation",
      "api-account",
      "worker-account",
      "tasks-invoker-account",
      "scheduler-invoker-account",
      "frontend-invoker-account",
    ]);
    // No step retires a row another of its rows depends on.
    for (const step of previewDeliverySteps) {
      const retired = retiredOf(step);
      for (const id of retired) {
        expect(downstreamIn(receiptIds(step), id)).toEqual([]);
      }
    }
  });

  for (const step of previewDeliverySteps) {
    const retired = retiredOf(step);
    const removals = removalsOf(step);
    test(`${step.id} retires ${retired.join(", ")}`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seed(storage, step);
      const ids = receiptIds(step);
      const exit = await run(
        storage,
        (state) =>
          Effect.gen(function* () {
            const listed = yield* state.list(stageRequest);
            const rows = yield* planRows(state, ids);
            const beforeChanges = yield* state.ownsRemoval();
            yield* applyStep(state, rows, step);
            const owned = yield* state.ownsRemoval();
            const early = state.confirmed();
            const released = yield* state.confirmRemoval();
            const marked = retired.map(
              (id) => storage.objects.get(rowKeyOf(id))?.generation
            );
            const partial: Array<unknown> = [];
            for (const id of retired) {
              partial.push(state.confirmed());
              yield* state.delete(rowRequest(id));
            }
            const after = yield* state.ownsRemoval();
            const relisted = yield* state.list(stageRequest);
            yield* planRows(state, relisted);
            return {
              listed,
              beforeChanges,
              owned,
              early,
              released,
              marked,
              partial,
              after,
              relisted,
              confirmed: state.confirmed(),
            };
          }),
        { generations: receipt, stepId: step.id }
      );
      const value = finished(exit);
      const surviving = ids.filter((id) => !retired.includes(id));
      expect([...value.listed].sort()).toEqual([...ids].sort());
      expect(value.beforeChanges).toBe(false);
      expect(value.owned).toBe(true);
      expect(value.early).toBeUndefined();
      expect(value.released).toBe(true);
      expect(value.partial).toEqual(retired.map(() => undefined));
      expect(value.after).toBe(false);
      expect([...value.relisted].sort()).toEqual([...surviving].sort());
      expect(Object.isFrozen(value.confirmed)).toBe(true);
      // Parents stand at their one write; every other row at its receipt.
      expect(value.confirmed).toEqual(
        Object.fromEntries(
          surviving.map((id) => [
            id,
            storage.objects.get(rowKeyOf(id))?.generation ?? "",
          ])
        )
      );
      for (const id of surviving) {
        const object = storage.objects.get(rowKeyOf(id));
        const edges = removals.get(id);
        expect(rowUploads(storage.calls, id)).toEqual(
          edges ? [receipt[id] ?? ""] : []
        );
        if (!edges) {
          expect(object?.generation).toBe(receipt[id]);
          continue;
        }
        expect(JSON.parse(object?.text ?? "{}")).toEqual(
          rowValue(
            id,
            downstreamIn(ids, id).filter((edge) => !edges.includes(edge))
          )
        );
      }
      for (const id of retired) {
        expect(rowUploads(storage.calls, id)).toEqual([receipt[id] ?? ""]);
        expect(storage.objects.has(rowKeyOf(id))).toBe(false);
      }
      // Every parent update lands before the first marker.
      const uploads = rowUploadsOnly(storage).map(
        (call) => call.url.searchParams.get("name") ?? ""
      );
      expect(uploads).toEqual([
        ...[...removals.keys()].map((id) => rowKeyOf(id)),
        ...retired.map((id) => rowKeyOf(id)),
      ]);
      expect(
        rowDeletes(storage.calls).map((call) =>
          call.url.searchParams.get("ifGenerationMatch")
        )
      ).toEqual(value.marked.map((generation) => generation ?? ""));
      expect(storage.objects.has(leaseKey)).toBe(false);
      expect(
        storage.calls.filter(
          (call) =>
            call.method === "DELETE" && !call.url.pathname.includes("/o/")
        )
      ).toEqual([]);
      expectConfined(storage.calls, ids);
    });
  }

  test("confirms an empty stage after the last row", async () => {
    const { value, storage } = await planned(
      "frontend-invoker-account",
      (state, rows) =>
        Effect.gen(function* () {
          yield* applyStep(state, rows, stepOf("frontend-invoker-account"));
          yield* state.confirmRemoval();
          yield* state.delete(
            rowRequest(previewAccountLogicalIds["frontend-invoker"])
          );
          return state.confirmed();
        })
    );
    expect(value).toEqual({});
    expect(Object.isFrozen(value)).toBe(true);
    expect(
      [...storage.objects.keys()].filter((key) => key.startsWith(prefixOf()))
    ).toEqual([]);
  });

  test("leaves another PR's stage untouched", async () => {
    const storage = syntheticStorage(bucket);
    const other = 1879;
    const step = stepOf("database-access");
    seed(storage, step, other);
    const before = [...storage.objects].filter(([key]) =>
      key.startsWith(prefixOf(other))
    );
    const { value } = await planned(
      step.id,
      (state, rows) =>
        Effect.gen(function* () {
          yield* applyStep(state, rows, step);
          yield* state.confirmRemoval();
          for (const id of retiredOf(step)) yield* state.delete(rowRequest(id));
          return state.confirmed();
        }),
      { storage }
    );
    expect(value).toBeDefined();
    expect(
      [...storage.objects].filter(([key]) => key.startsWith(prefixOf(other)))
    ).toEqual(before);
    expectConfined(storage.calls, receiptIds(step));
  });
});

describe("before any request", () => {
  const first = stepOf("tasks-worker-invoker");
  const refused: ReadonlyArray<
    [
      string,
      (
        receipt: Record<string, string>
      ) => Partial<PreviewDeliveryRetirementStateOptions>,
    ]
  > = [
    ["a PR number that is not positive", () => ({ prNumber: 0 })],
    [
      "a token that is not redacted",
      () => ({ accessToken: untyped(JSON.stringify(syntheticToken)) }),
    ],
    ["a missing transport", () => ({ request: untyped("null") })],
    ["an unknown step", () => ({ stepId: "queue" })],
    ["an empty step ID", () => ({ stepId: "" })],
    ["a step ID with other case", () => ({ stepId: "Tasks-Worker-Invoker" })],
    ["a step ID with padding", () => ({ stepId: " tasks-worker-invoker" })],
    [
      "a step object instead of its ID",
      () => ({ stepId: untyped(JSON.stringify(first)) }),
    ],
    [
      "a step ID in a list",
      () => ({ stepId: untyped('["tasks-worker-invoker"]') }),
    ],
    ["a boxed step ID", () => ({ stepId: Object(first.id) })],
    ["a step index", () => ({ stepId: untyped("0") })],
    ["no generations", () => ({ generations: untyped("null") })],
    [
      "a missing generation",
      ({ [previewAccountLogicalIds.api]: _, ...rest }) => ({
        generations: rest,
      }),
    ],
    [
      "the receipt of a later step",
      (receipt) => ({ generations: receipt, stepId: "tasks-worker-service" }),
    ],
    [
      "a queue row",
      (receipt) => ({
        generations: {
          ...receipt,
          [leftoverQueue]: "52",
        },
      }),
    ],
    [
      "a generation that is not canonical",
      (receipt) => ({
        generations: { ...receipt, [previewAccountLogicalIds.api]: "01" },
      }),
    ],
    [
      "an extra key",
      (receipt) => ({ generations: { ...receipt, Extra: "1" } }),
    ],
    [
      "caller-supplied rows",
      () => untyped(JSON.stringify({ rows: first.rows })),
    ],
    [
      "a caller-supplied retirement selector",
      () => untyped(JSON.stringify({ retired: retiredOf(first) })),
    ],
    [
      "caller-supplied parents",
      () => untyped(JSON.stringify({ removals: { Extra: ["Other"] } })),
    ],
  ];

  for (const [name, options] of refused) {
    test(`refuse ${name}`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seed(storage, first);
      const exit = await run(storage, () => Effect.void, {
        generations: receipt,
        stepId: first.id,
        ...options(receipt),
      });
      expect(failureOf(exit).message).toBe(failures.scope);
      expect(storage.calls).toEqual([]);
    });
  }

  test("refuse a symbol option", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage, first);
    const exit = await makePreviewDeliveryRetirementState({
      prNumber,
      accessToken: Redacted.make(syntheticToken),
      request: storage.request,
      generations: receipt,
      stepId: first.id,
      ...{ [Symbol("step")]: "database-secret" },
    }).pipe(
      Effect.scoped,
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.runPromiseExit
    );
    expect(failureOf(exit).message).toBe(failures.scope);
    expect(storage.calls).toEqual([]);
  });

  test("the grant and queue stores refuse a delivery step, typed or not", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage, first);
    const access = {
      prNumber,
      accessToken: Redacted.make(syntheticToken),
      request: storage.request,
      generations: receipt,
    };
    const attempts = [
      makePreviewGrantRetirementState({
        ...access,
        ...untyped<PreviewGrantRetirementStateOptions>(
          JSON.stringify({ stepId: first.id, action: "queue", publishing: [] })
        ),
      }),
      makePreviewGrantRetirementState({
        ...access,
        ...untyped<PreviewGrantRetirementStateOptions>(
          JSON.stringify({ action: first.id, publishing: previewQueueTopics })
        ),
      }),
      makePreviewQueueRemovalState({
        ...access,
        ...untyped<PreviewQueueRemovalStateOptions>(
          JSON.stringify({ stepId: first.id, remaining: [] })
        ),
      }),
      makePreviewQueueRemovalState({
        ...access,
        ...untyped<PreviewQueueRemovalStateOptions>(
          JSON.stringify({ remaining: [first.id] })
        ),
      }),
    ];
    for (const attempt of attempts) {
      const exit = await attempt.pipe(
        Effect.scoped,
        Effect.provide(SecureRandom.layerWebCrypto),
        Effect.runPromiseExit
      );
      expect(failureOf(exit).message).toBe(failures.scope);
    }
    expect(storage.calls).toEqual([]);
  });
});

const invoker = stepOf("tasks-worker-invoker");
const invokerRow = retiredOf(invoker)[0] ?? "";
const [serviceParent = "", accountParent = ""] = invoker.rows[0]?.parents ?? [];
const access = stepOf("database-access");
const [apiAccessor = "", workerAccessor = ""] = retiredOf(access);
const secret = stepOf("database-secret").rows[0]?.logicalId ?? "";
const settingsAccess = stepOf("settings-access");
const [settingsApiAccessor = ""] = retiredOf(settingsAccess);
const settingsSecret = stepOf("settings-secret").rows[0]?.logicalId ?? "";
const invocation = stepOf("tasks-invocation");
const tasksInvoker = previewAccountLogicalIds["tasks-invoker"];

describe("parent updates", () => {
  const refused: ReadonlyArray<
    [string, string, string, (row: ResourceState) => ResourceState]
  > = [
    [
      "a parent rewritten unchanged",
      invoker.id,
      serviceParent,
      (row) => ({ ...row }),
    ],
    [
      "a parent dropping an edge of another step",
      access.id,
      previewAccountLogicalIds.api,
      (row) => ({
        ...row,
        downstream: row.downstream.filter((edge) => edge === apiAccessor),
      }),
    ],
    [
      "a parent dropping its edge and a later step's edge",
      access.id,
      previewAccountLogicalIds.api,
      (row) => ({ ...row, downstream: [] }),
    ],
    [
      "a shared parent dropping only one of the step's rows",
      invocation.id,
      tasksInvoker,
      (row) => ({ ...row, downstream: row.downstream.slice(1) }),
    ],
    [
      "a shared parent dropping only one of the step's rows",
      access.id,
      secret,
      (row) => ({
        ...row,
        downstream: row.downstream.filter((edge) => edge !== apiAccessor),
      }),
    ],
    [
      "a parent dropping its edge and changing attributes",
      invoker.id,
      accountParent,
      (row) => ({
        ...row,
        downstream: row.downstream.filter((edge) => edge !== invokerRow),
        attr: { note: "moved" },
      }),
    ],
    [
      "a parent dropping its edge and adding another",
      invoker.id,
      accountParent,
      (row) => ({
        ...row,
        downstream: ["Extra"],
      }),
    ],
    [
      "a parent dropping its edge as deleting",
      invoker.id,
      serviceParent,
      (row) => ({
        ...withStatus(row, "deleting"),
        downstream: [],
      }),
    ],
    [
      "a sibling of a later step",
      invoker.id,
      previewAccountLogicalIds.worker,
      (row) => ({ ...row, downstream: row.downstream.slice(1) }),
    ],
    [
      "a sibling of a later step as deleting",
      invoker.id,
      previewAccountLogicalIds["frontend-invoker"],
      (row) => withStatus(row, "deleting"),
    ],
    [
      "a shared settings parent dropping only one of the step's rows",
      settingsAccess.id,
      settingsSecret,
      (row) => ({
        ...row,
        downstream: row.downstream.filter(
          (edge) => edge !== settingsApiAccessor
        ),
      }),
    ],
    [
      "a later settings secret row as deleting during settings-access",
      settingsAccess.id,
      settingsSecret,
      (row) => withStatus(row, "deleting"),
    ],
    [
      "a later step's row as deleting",
      access.id,
      secret,
      (row) => withStatus(row, "deleting"),
    ],
  ];

  for (const [name, stepId, id, edit] of refused) {
    test(`refuse ${name} and close`, async () => {
      const { value, storage } = await planned(stepId, (state, rows) =>
        Effect.gen(function* () {
          const write = yield* Effect.exit(
            state.set({ ...rowRequest(id), value: edit(rowOf(rows, id)) })
          );
          const retired = retiredOf(stepOf(stepId))[0] ?? "";
          return { write, after: yield* closedAfter(state, rows, retired) };
        })
      );
      expect(failureOf(value.write).message).toBe(failures.scope);
      expectClosed(value.after);
      expect(rowUploadsOnly(storage)).toEqual([]);
    });
  }

  test("refuse a second parent update and close", async () => {
    const { value, storage } = await planned(invoker.id, (state, rows) =>
      Effect.gen(function* () {
        yield* dropEdges(state, rows, serviceParent, [invokerRow]);
        const again = yield* Effect.exit(
          dropEdges(state, rows, serviceParent, [invokerRow])
        );
        return { again, after: yield* closedAfter(state, rows, invokerRow) };
      })
    );
    expect(failureOf(value.again).message).toBe(failures.scope);
    expectClosed(value.after);
    expect(rowUploads(storage.calls, serviceParent)).toHaveLength(1);
  });

  test("close when another writer moved a parent before its update", async () => {
    const { value, storage } = await planned(
      invoker.id,
      (state, rows, storage) =>
        Effect.gen(function* () {
          const moved = storage.put(
            rowKeyOf(serviceParent),
            storage.objects.get(rowKeyOf(serviceParent))?.text ?? ""
          );
          const write = yield* Effect.exit(
            dropEdges(state, rows, serviceParent, [invokerRow])
          );
          return {
            moved,
            write,
            after: yield* closedAfter(state, rows, invokerRow),
          };
        })
    );
    expect(failureOf(value.write).message).toBe(failures.conflict);
    expectClosed(value.after);
    expect(storage.objects.get(rowKeyOf(serviceParent))?.generation).toBe(
      value.moved.generation
    );
  });
});

describe("retired row markers", () => {
  test("refuse a marker before every parent update and close", async () => {
    const { value, storage } = await planned(invoker.id, (state, rows) =>
      Effect.gen(function* () {
        yield* dropEdges(state, rows, serviceParent, [invokerRow]);
        const write = yield* Effect.exit(markDeleting(state, rows, invokerRow));
        const parent = yield* Effect.exit(
          dropEdges(state, rows, accountParent, [invokerRow])
        );
        return { write, parent, owns: yield* state.ownsRemoval() };
      })
    );
    expect(failureOf(value.write).message).toBe(failures.scope);
    expect(failureOf(value.parent).message).toBe(failures.closed);
    expect(value.owns).toBe(false);
    expect(rowUploads(storage.calls, invokerRow)).toEqual([]);
    expect(rowUploads(storage.calls, accountParent)).toEqual([]);
  });

  test("refuse a marker of a step without parents before it was read", async () => {
    const storage = syntheticStorage(bucket);
    const step = stepOf("database-secret");
    const receipt = seed(storage, step);
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const write = yield* Effect.exit(
            state.set({
              ...rowRequest(secret),
              value: withStatus(rowValue(secret, []), "deleting"),
            })
          );
          return { write, owns: yield* state.ownsRemoval() };
        }),
      { generations: receipt, stepId: step.id }
    );
    const value = finished(exit);
    expect(failureOf(value.write).message).toBe(failures.scope);
    expect(value.owns).toBe(false);
    expect(rowUploads(storage.calls, secret)).toEqual([]);
  });

  const refused: ReadonlyArray<
    [string, (row: ResourceState) => ResourceState]
  > = [
    ["as updated", (row) => withStatus(row, "updated")],
    ["unchanged", (row) => ({ ...row })],
    [
      "with a new dependent",
      (row) => ({ ...withStatus(row, "deleting"), downstream: ["Extra"] }),
    ],
    [
      "with new attributes",
      (row) => ({ ...withStatus(row, "deleting"), attr: { note: "moved" } }),
    ],
    [
      "with a retain policy",
      (row) => ({ ...withStatus(row, "deleting"), removalPolicy: "retain" }),
    ],
    [
      "with an interrupted marker",
      (row) => ({ ...withStatus(row, "deleting"), propsIncomplete: true }),
    ],
  ];

  for (const [name, edit] of refused) {
    test(`refuse a marker ${name} and close`, async () => {
      const { value, storage } = await planned(invoker.id, (state, rows) =>
        Effect.gen(function* () {
          yield* dropEdges(state, rows, serviceParent, [invokerRow]);
          yield* dropEdges(state, rows, accountParent, [invokerRow]);
          const write = yield* Effect.exit(
            state.set({
              ...rowRequest(invokerRow),
              value: edit(rowOf(rows, invokerRow)),
            })
          );
          return { write, after: yield* closedAfter(state, rows, invokerRow) };
        })
      );
      expect(failureOf(value.write).message).toBe(failures.scope);
      expectClosed(value.after);
      expect(rowUploads(storage.calls, invokerRow)).toEqual([]);
    });
  }

  test("refuse a second marker and close", async () => {
    const { value, storage } = await planned(invoker.id, (state, rows) =>
      Effect.gen(function* () {
        yield* applyStep(state, rows, invoker);
        const again = yield* Effect.exit(markDeleting(state, rows, invokerRow));
        return { again, owns: yield* state.ownsRemoval() };
      })
    );
    expect(failureOf(value.again).message).toBe(failures.scope);
    expect(value.owns).toBe(false);
    expect(rowUploads(storage.calls, invokerRow)).toHaveLength(1);
  });

  const unremovable: ReadonlyArray<
    [string, (row: ResourceState) => ResourceState]
  > = [
    [
      "a later row still depends on it",
      (row) => ({ ...row, downstream: [previewAccountLogicalIds.api] }),
    ],
    [
      "it carries a binding",
      (row) => ({ ...row, bindings: [{ sid: "synthetic", data: {} }] }),
    ],
    [
      "an interrupted adoption left its marker",
      (row) => ({ ...row, adoptionBlocked: "migrated-fqn" }),
    ],
    [
      "an interrupted adoption is pending",
      (row) => untyped(JSON.stringify({ ...row, adopting: true })),
    ],
    [
      "an interrupted create left its marker",
      (row) => ({ ...row, propsIncomplete: true }),
    ],
    ["its policy retains it", (row) => ({ ...row, removalPolicy: "retain" })],
    ["its policy protects it", (row) => ({ ...row, removalPolicy: "protect" })],
    [
      "it carries no policy",
      ({ removalPolicy: _, ...row }) => untyped(JSON.stringify(row)),
    ],
  ];

  for (const step of [invoker, access, settingsAccess, invocation]) {
    for (const [name, edit] of unremovable) {
      test(`refuse every marker of ${step.id} when one row has ${name}`, async () => {
        const retired = retiredOf(step);
        const target = retired.at(-1) ?? "";
        const { value, storage } = await planned(
          step.id,
          (state, rows) =>
            Effect.gen(function* () {
              for (const [parent, edges] of removalsOf(step)) {
                yield* dropEdges(state, rows, parent, edges);
              }
              const writes: Array<Exit.Exit<unknown, StateStoreError>> = [];
              for (const id of retired) {
                writes.push(yield* Effect.exit(markDeleting(state, rows, id)));
              }
              return {
                writes,
                owns: yield* state.ownsRemoval(),
                confirmed: state.confirmed(),
              };
            }),
          {
            rowAt: (id, ids) => {
              const row = rowValue(id, downstreamIn(ids, id));
              return id === target ? edit(row) : row;
            },
          }
        );
        // Earlier rows of the step may mark; the last one never does.
        expect(failureOf(value.writes.at(-1)).message).toBe(failures.scope);
        expect(value.owns).toBe(false);
        expect(value.confirmed).toBeUndefined();
        expect(rowUploads(storage.calls, target)).toEqual([]);
        expect(rowDeletes(storage.calls)).toEqual([]);
      });
    }
  }
});

describe("row deletes", () => {
  test("refuse a delete before the removal is confirmed and close", async () => {
    const { value, storage } = await planned(invoker.id, (state, rows) =>
      Effect.gen(function* () {
        yield* applyStep(state, rows, invoker);
        const owned = yield* state.ownsRemoval();
        const removal = yield* Effect.exit(
          state.delete(rowRequest(invokerRow))
        );
        return { owned, removal, after: yield* state.ownsRemoval() };
      })
    );
    expect(value.owned).toBe(true);
    expect(failureOf(value.removal).message).toBe(failures.scope);
    expect(value.after).toBe(false);
    expect(rowDeletes(storage.calls)).toEqual([]);
  });

  for (const [name, id] of [
    ["an updated parent", serviceParent],
    ["a later step's row", previewAccountLogicalIds.api],
  ] as const) {
    test(`refuse a delete of ${name} even after confirmation`, async () => {
      const { value, storage } = await planned(invoker.id, (state, rows) =>
        Effect.gen(function* () {
          yield* applyStep(state, rows, invoker);
          const released = yield* state.confirmRemoval();
          const removal = yield* Effect.exit(state.delete(rowRequest(id)));
          const after = yield* Effect.exit(
            state.delete(rowRequest(invokerRow))
          );
          return { released, removal, after, confirmed: state.confirmed() };
        })
      );
      expect(value.released).toBe(true);
      expect(failureOf(value.removal).message).toBe(failures.scope);
      expect(failureOf(value.after).message).toBe(failures.closed);
      expect(value.confirmed).toBeUndefined();
      expect(rowDeletes(storage.calls)).toEqual([]);
    });
  }

  test("refuse a second delete of one row", async () => {
    const { value, storage } = await planned(access.id, (state, rows) =>
      Effect.gen(function* () {
        yield* applyStep(state, rows, access);
        yield* state.confirmRemoval();
        yield* state.delete(rowRequest(apiAccessor));
        const again = yield* Effect.exit(state.delete(rowRequest(apiAccessor)));
        const other = yield* Effect.exit(
          state.delete(rowRequest(workerAccessor))
        );
        return { again, other, confirmed: state.confirmed() };
      })
    );
    expect(failureOf(value.again).message).toBe(failures.scope);
    expect(failureOf(value.other).message).toBe(failures.closed);
    expect(value.confirmed).toBeUndefined();
    expect(rowDeletes(storage.calls)).toHaveLength(1);
    expect(storage.objects.has(rowKeyOf(workerAccessor))).toBe(true);
  });

  test("refuse a stage-wide delete", async () => {
    const { value, storage } = await planned(invoker.id, (state, rows) =>
      Effect.gen(function* () {
        yield* applyStep(state, rows, invoker);
        yield* state.confirmRemoval();
        const stage = yield* Effect.exit(state.deleteStack(stageRequest));
        return { stage, after: yield* closedAfter(state, rows, invokerRow) };
      })
    );
    expect(failureOf(value.stage).message).toBe(failures.scope);
    expect(rowDeletes(storage.calls)).toEqual([]);
    expect(storage.objects.has(rowKeyOf(invokerRow))).toBe(true);
    expect(value.after.confirmed).toBeUndefined();
  });

  for (const change of ["moved", "expired"]) {
    test(`never delete a row after the confirmed lease has ${change}`, async () => {
      const { value, storage } = await planned(
        invoker.id,
        (state, rows, storage) =>
          Effect.gen(function* () {
            yield* applyStep(state, rows, invoker);
            expect(yield* state.confirmRemoval()).toBe(true);
            if (change === "moved") {
              storage.put(
                leaseKey,
                JSON.stringify({
                  token: "other",
                  expiresAt: Date.now() + 60_000,
                })
              );
              return {
                removal: yield* Effect.exit(
                  state.delete(rowRequest(invokerRow))
                ),
                confirmed: state.confirmed(),
              };
            }
            return yield* Effect.gen(function* () {
              yield* TestClock.setTime(Date.now() + 120_000);
              return {
                removal: yield* Effect.exit(
                  state.delete(rowRequest(invokerRow))
                ),
                confirmed: state.confirmed(),
              };
            }).pipe(Effect.provide(TestClock.layer()));
          })
      );
      expect(failureOf(value.removal).message).toBe(failures.changing);
      expect(value.confirmed).toBeUndefined();
      expect(rowDeletes(storage.calls)).toEqual([]);
      expect(storage.objects.has(rowKeyOf(invokerRow))).toBe(true);
    });
  }

  for (const [name, id] of [
    ["an updated parent", serviceParent],
    ["an untouched row", previewAccountLogicalIds["frontend-invoker"]],
  ] as const) {
    test(`never delete after another writer moved ${name}`, async () => {
      const { value, storage } = await planned(
        invoker.id,
        (state, rows, storage) =>
          Effect.gen(function* () {
            yield* applyStep(state, rows, invoker);
            expect(yield* state.confirmRemoval()).toBe(true);
            storage.put(
              rowKeyOf(id),
              storage.objects.get(rowKeyOf(id))?.text ?? ""
            );
            return {
              removal: yield* Effect.exit(state.delete(rowRequest(invokerRow))),
              confirmed: state.confirmed(),
            };
          })
      );
      expect(failureOf(value.removal).message).toBe(failures.changing);
      expect(value.confirmed).toBeUndefined();
      expect(rowDeletes(storage.calls)).toEqual([]);
    });
  }

  test("close on a failed delete and never retry it", async () => {
    const { value, storage } = await planned(
      access.id,
      (state, rows, storage) =>
        Effect.gen(function* () {
          yield* applyStep(state, rows, access);
          yield* state.confirmRemoval();
          storage.intercept((call) =>
            call.method === "DELETE" &&
            decodeURIComponent(call.url.pathname).endsWith(
              `/${apiAccessor}.json`
            )
              ? new Response("unavailable", { status: 503 })
              : undefined
          );
          const failed = yield* Effect.exit(
            state.delete(rowRequest(apiAccessor))
          );
          storage.intercept(undefined);
          const again = yield* Effect.exit(
            state.delete(rowRequest(apiAccessor))
          );
          const other = yield* Effect.exit(
            state.delete(rowRequest(workerAccessor))
          );
          return { failed, again, other, confirmed: state.confirmed() };
        })
    );
    expect(failureOf(value.failed).message).toBe(failures.undeletable);
    expect(failureOf(value.again).message).toBe(failures.closed);
    expect(failureOf(value.other).message).toBe(failures.closed);
    expect(value.confirmed).toBeUndefined();
    expect(rowDeletes(storage.calls)).toHaveLength(1);
    expect(storage.objects.has(rowKeyOf(apiAccessor))).toBe(true);
    expect(storage.objects.has(rowKeyOf(workerAccessor))).toBe(true);
  });
});

describe("the removal checks", () => {
  test("require every marker of a multi-row step", async () => {
    const { value } = await planned(invocation.id, (state, rows) =>
      Effect.gen(function* () {
        for (const [parent, edges] of removalsOf(invocation)) {
          yield* dropEdges(state, rows, parent, edges);
        }
        const [firstRow = "", ...rest] = retiredOf(invocation);
        const parentsOnly = yield* state.ownsRemoval();
        yield* markDeleting(state, rows, firstRow);
        const partial = yield* state.ownsRemoval();
        for (const id of rest) yield* markDeleting(state, rows, id);
        return { parentsOnly, partial, owned: yield* state.ownsRemoval() };
      })
    );
    expect(value).toEqual({ parentsOnly: false, partial: false, owned: true });
  });

  test("require every other row to have been read", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage, invoker);
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(state, [
            invokerRow,
            serviceParent,
            accountParent,
          ]);
          yield* applyStep(state, rows, invoker);
          const partial = yield* state.ownsRemoval();
          yield* planRows(state, receiptIds(invoker));
          return { partial, owned: yield* state.ownsRemoval() };
        }),
      { generations: receipt, stepId: invoker.id }
    );
    expect(finished(exit)).toEqual({ partial: false, owned: true });
  });

  test("deny the removal after the lease moved to another deploy", async () => {
    const { value } = await planned(invoker.id, (state, rows, storage) =>
      Effect.gen(function* () {
        yield* applyStep(state, rows, invoker);
        storage.put(
          leaseKey,
          JSON.stringify({ token: "other", expiresAt: Date.now() + 60_000 })
        );
        return {
          owned: yield* state.ownsRemoval(),
          released: yield* state.confirmRemoval(),
          confirmed: state.confirmed(),
        };
      })
    );
    expect(value).toEqual({
      owned: false,
      released: false,
      confirmed: undefined,
    });
  });

  test("deny the removal once the lease expired", async () => {
    const { value } = await planned(invoker.id, (state, rows) =>
      Effect.gen(function* () {
        yield* applyStep(state, rows, invoker);
        return yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.now() + 120_000);
          return {
            owned: yield* state.ownsRemoval(),
            released: yield* state.confirmRemoval(),
          };
        }).pipe(Effect.provide(TestClock.layer()));
      })
    );
    expect(value).toEqual({ owned: false, released: false });
  });

  const stageChanges: ReadonlyArray<
    [string, (storage: SyntheticStorage) => void, string]
  > = [
    [
      "a foreign object",
      (storage) => storage.put(`${prefixOf()}Foreign.json`, "{}"),
      failures.foreign,
    ],
    [
      "a leftover queue",
      (storage) =>
        storage.put(
          rowKeyOf(leftoverQueue),
          JSON.stringify(rowValue(leftoverQueue, []))
        ),
      failures.foreign,
    ],
    [
      "a missing later row",
      (storage) =>
        storage.objects.delete(rowKeyOf(previewAccountLogicalIds.api)),
      failures.changing,
    ],
    [
      "a rewritten updated parent",
      (storage) =>
        storage.put(
          rowKeyOf(serviceParent),
          storage.objects.get(rowKeyOf(serviceParent))?.text ?? ""
        ),
      failures.changing,
    ],
    [
      "a rewritten marker",
      (storage) =>
        storage.put(
          rowKeyOf(invokerRow),
          storage.objects.get(rowKeyOf(invokerRow))?.text ?? ""
        ),
      failures.changing,
    ],
  ];

  for (const [name, change, message] of stageChanges) {
    test(`fail and close for ${name}`, async () => {
      const { value, storage } = await planned(
        invoker.id,
        (state, rows, storage) =>
          Effect.gen(function* () {
            yield* applyStep(state, rows, invoker);
            change(storage);
            const owned = yield* Effect.exit(state.ownsRemoval());
            return {
              owned,
              confirm: yield* Effect.exit(state.confirmRemoval()),
              confirmed: state.confirmed(),
            };
          })
      );
      expect(failureOf(value.owned).message).toBe(message);
      // A stale row may close the receipt, but must not prevent release
      // of this deploy's own current lease. Foreign keys still block reads.
      if (message === failures.changing)
        expect(storage.objects.has(leaseKey)).toBe(false);
      expect(value.confirm).not.toEqual(Exit.succeed(true));
      expect(value.confirmed).toBeUndefined();
    });
  }

  test("fail the plan when an earlier step's row is left over", async () => {
    const storage = syntheticStorage(bucket);
    const step = stepOf("tasks-worker-service");
    const receipt = seed(storage, step);
    storage.put(rowKeyOf(invokerRow), JSON.stringify(rowValue(invokerRow, [])));
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const plan = yield* Effect.exit(planRows(state, receiptIds(step)));
          return { plan, owns: yield* state.ownsRemoval() };
        }),
      { generations: receipt, stepId: step.id }
    );
    const value = finished(exit);
    expect(failureOf(value.plan).message).toBe(failures.foreign);
    expect(value.owns).toBe(false);
    expect(rowUploadsOnly(storage)).toEqual([]);
  });

  test("fail settings-access when database-secret is left over and settings-secret when settings-access is left over", async () => {
    for (const [stepId, leftover] of [
      ["settings-access", secret],
      ["settings-secret", settingsApiAccessor],
    ] as const) {
      const storage = syntheticStorage(bucket);
      const step = stepOf(stepId);
      const receipt = seed(storage, step);
      storage.put(rowKeyOf(leftover), JSON.stringify(rowValue(leftover, [])));
      const exit = await run(
        storage,
        (state) =>
          Effect.gen(function* () {
            const plan = yield* Effect.exit(planRows(state, receiptIds(step)));
            return { plan, owns: yield* state.ownsRemoval() };
          }),
        { generations: receipt, stepId }
      );
      const value = finished(exit);
      expect(failureOf(value.plan).message).toBe(failures.foreign);
      expect(value.owns).toBe(false);
      expect(rowUploadsOnly(storage)).toEqual([]);
    }
  });
});

describe("row reads", () => {
  const pending: ReadonlyArray<
    [string, (row: ResourceState) => ResourceState]
  > = [
    ["a row still deleting", (row) => withStatus(row, "deleting")],
    ["a row being updated", (row) => withStatus(row, "updated")],
    [
      "a row still creating",
      (row) => untyped(JSON.stringify({ ...row, status: "creating" })),
    ],
    ["a row of another logical ID", (row) => ({ ...row, fqn: "Other" })],
  ];

  for (const [name, edit] of pending) {
    test(`fail and close for ${name}`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seed(storage, invoker, prNumber, (id, ids) => {
        const row = rowValue(id, downstreamIn(ids, id));
        return id === invokerRow ? edit(row) : row;
      });
      const exit = await run(
        storage,
        (state) =>
          Effect.gen(function* () {
            const read = yield* Effect.exit(state.get(rowRequest(invokerRow)));
            return { read, owns: yield* state.ownsRemoval() };
          }),
        { generations: receipt, stepId: invoker.id }
      );
      const value = finished(exit);
      expect(failureOf(value.read).message).toBe(failures.malformed);
      expect(value.owns).toBe(false);
      expect(rowUploadsOnly(storage)).toEqual([]);
    });
  }
});
