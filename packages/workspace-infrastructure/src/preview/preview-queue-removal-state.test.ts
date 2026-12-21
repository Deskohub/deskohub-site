import { describe, expect, test } from "bun:test";
import {
  previewFoundationLogicalIds as foundationIds,
  previewAccountLogicalIds,
  previewDeliverySteps,
  previewInitialServiceDependents,
  previewQueueEnqueuerLogicalId,
  previewQueueLogicalIds,
  previewQueueTopics,
  previewClosedServiceLogicalIds as serviceIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type { ResourceState } from "alchemy/State/ResourceState";
import type { StateService, StateStoreError } from "alchemy/State/State";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import type { PreviewQueueTopic } from "./preview-environment-queues";
import {
  previewGrantRetirementStateFailures as failures,
  makePreviewGrantRetirementState,
  makePreviewQueueRemovalState,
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

const all = [...previewQueueTopics];
const queueOf = (topic: PreviewQueueTopic) => previewQueueLogicalIds[topic];
const queueIds = new Set(all.map(queueOf));

/** The foundation's and closed services' rows other than the queues. */
const unqueued = [...foundationIds, ...serviceIds].filter(
  (id) => !queueIds.has(id)
);

/** The receipt's logical IDs while `remaining` queues exist. */
const receiptIds = (remaining: ReadonlyArray<PreviewQueueTopic>) => [
  ...unqueued,
  ...remaining.map(queueOf),
];

/** Each row's dependents once no topic publishes. */
const downstreamOf = (id: string) =>
  (previewInitialServiceDependents[id] ?? []).filter((dependent) =>
    serviceIds.includes(dependent)
  );

const seed = (
  storage: SyntheticStorage,
  remaining: ReadonlyArray<PreviewQueueTopic> = all,
  pr = prNumber,
  rowAt: (id: string) => ResourceState = (id) => rowValue(id, downstreamOf(id))
) =>
  Object.fromEntries(
    receiptIds(remaining).map((id) => [
      id,
      storage.put(rowKeyOf(id, pr), JSON.stringify(rowAt(id))).generation,
    ])
  );

type Store = StateService & PreviewGrantRetirementChecks;

const run = <A>(
  storage: SyntheticStorage,
  body: (state: Store) => Effect.Effect<A, StateStoreError>,
  options: Partial<PreviewQueueRemovalStateOptions> = {}
) =>
  Effect.gen(function* () {
    const state = yield* makePreviewQueueRemovalState({
      prNumber,
      accessToken: Redacted.make(syntheticToken),
      request: storage.request,
      generations: {},
      remaining: all,
      ...options,
    });
    return yield* body(state);
  }).pipe(
    Effect.scoped,
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.runPromiseExit
  );

const markDeleting = (state: StateService, rows: Rows, id: string) =>
  state.set({
    ...rowRequest(id),
    value: withStatus(rowOf(rows, id), "deleting"),
  });

const suffixes = all.map((_, index) => all.slice(index));

describe("removing the first remaining queue", () => {
  test("covers each stage size from every queue to the last one", () => {
    expect(suffixes.map((remaining) => receiptIds(remaining).length)).toEqual([
      24, 23, 22, 21, 20,
    ]);
    expect(unqueued).toHaveLength(19);
    const delivery = previewDeliverySteps.flatMap(({ rows }) =>
      rows.map(({ logicalId }) => logicalId)
    );
    expect(unqueued.toSorted()).toEqual(delivery.toSorted());
  });

  for (const remaining of suffixes) {
    const [first] = remaining;
    if (first === undefined) throw new Error("no queue");
    const removed = queueOf(first);
    test(`removes ${removed} and confirms ${remaining.length - 1} other queues`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seed(storage, remaining);
      const ids = receiptIds(remaining);
      const exit = await run(
        storage,
        (state) =>
          Effect.gen(function* () {
            const listed = yield* state.list(stageRequest);
            const rows = yield* planRows(state, ids);
            const beforeMark = yield* state.ownsRemoval();
            yield* markDeleting(state, rows, removed);
            const owned = yield* state.ownsRemoval();
            const early = state.confirmed();
            const released = yield* state.confirmRemoval();
            const marked = storage.objects.get(rowKeyOf(removed))?.generation;
            yield* state.delete(rowRequest(removed));
            const after = yield* state.ownsRemoval();
            const relisted = yield* state.list(stageRequest);
            yield* planRows(state, relisted);
            return {
              listed,
              beforeMark,
              owned,
              early,
              released,
              marked,
              after,
              relisted,
              confirmed: state.confirmed(),
            };
          }),
        { generations: receipt, remaining }
      );
      const value = finished(exit);
      const surviving = ids.filter((id) => id !== removed);
      expect([...value.listed].sort()).toEqual([...ids].sort());
      expect(value.beforeMark).toBe(false);
      expect(value.owned).toBe(true);
      expect(value.early).toBeUndefined();
      expect(value.released).toBe(true);
      expect(value.after).toBe(false);
      expect([...value.relisted].sort()).toEqual([...surviving].sort());
      expect(Object.isFrozen(value.confirmed)).toBe(true);
      // Every other row stays at its receipt generation.
      expect(value.confirmed).toEqual(
        Object.fromEntries(surviving.map((id) => [id, receipt[id] ?? ""]))
      );
      expect(
        ids.filter((id) => rowUploads(storage.calls, id).length > 0)
      ).toEqual([removed]);
      expect(rowUploads(storage.calls, removed)).toEqual([
        receipt[removed] ?? "",
      ]);
      expect(
        rowDeletes(storage.calls).map((call) =>
          call.url.searchParams.get("ifGenerationMatch")
        )
      ).toEqual([value.marked ?? ""]);
      expect(storage.objects.has(rowKeyOf(removed))).toBe(false);
      for (const id of surviving) {
        expect(storage.objects.get(rowKeyOf(id))?.generation).toBe(receipt[id]);
      }
      expect(storage.objects.has(leaseKey)).toBe(false);
      expectConfined(storage.calls, ids);
    });
  }

  test("leaves another PR's stage untouched", async () => {
    const storage = syntheticStorage(bucket);
    const other = 1879;
    seed(storage, all, other);
    const before = [...storage.objects].filter(([key]) =>
      key.startsWith(prefixOf(other))
    );
    const receipt = seed(storage);
    const removed = queueOf("workspace-cache-invalidation");
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(state, receiptIds(all));
          yield* markDeleting(state, rows, removed);
          yield* state.confirmRemoval();
          yield* state.delete(rowRequest(removed));
          return state.confirmed();
        }),
      { generations: receipt }
    );
    expect(finished(exit)).toBeDefined();
    expect(
      [...storage.objects].filter(([key]) => key.startsWith(prefixOf(other)))
    ).toEqual(before);
    expectConfined(storage.calls, receiptIds(all));
  });
});

describe("before any request", () => {
  const [, second = "workspace-email-automation-unit"] = all;
  const refused: ReadonlyArray<
    [
      string,
      (
        receipt: Record<string, string>
      ) => Partial<PreviewQueueRemovalStateOptions>,
    ]
  > = [
    ["a PR number that is not positive", () => ({ prNumber: 0 })],
    ["a fractional PR number", () => ({ prNumber: 1.5 })],
    [
      "a token that is not redacted",
      () => ({ accessToken: untyped(JSON.stringify(syntheticToken)) }),
    ],
    ["a missing transport", () => ({ request: untyped("null") })],
    ["no remaining queue", () => ({ remaining: [] })],
    ["a prefix instead of a suffix", () => ({ remaining: all.slice(0, -1) })],
    [
      "a suffix with a gap",
      () => ({ remaining: [all[0] ?? second, ...all.slice(2)] }),
    ],
    ["a single queue that is not the last", () => ({ remaining: [second] })],
    [
      "queues out of canonical order",
      () => ({ remaining: [...all].reverse() }),
    ],
    ["a repeated queue", () => ({ remaining: [...all.slice(0, 1), ...all] })],
    [
      "an unknown queue",
      () => ({ remaining: untyped('["workspace-unknown"]') }),
    ],
    [
      "a list with a hole",
      () => {
        const sparse: Array<PreviewQueueTopic> = [...all];
        delete sparse[0];
        return { remaining: sparse };
      },
    ],
    [
      "a list with an extra key",
      () => ({ remaining: Object.assign([...all], { extra: true }) }),
    ],
    [
      "a remaining value that is not a list",
      () => ({ remaining: untyped('"workspace-cache-invalidation"') }),
    ],
    ["no generations", () => ({ generations: untyped("null") })],
    [
      "a missing generation",
      ({ [previewAccountLogicalIds.api]: _, ...rest }) => ({
        generations: rest,
      }),
    ],
    [
      "the receipt of more queues than remain",
      (receipt) => ({ generations: receipt, remaining: all.slice(1) }),
    ],
    [
      "an enqueuer grant row",
      (receipt) => ({
        generations: {
          ...receipt,
          [previewQueueEnqueuerLogicalId(
            queueOf("workspace-cache-invalidation"),
            "api"
          )]: "52",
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
      "a zero generation",
      (receipt) => ({
        generations: {
          ...receipt,
          [queueOf("workspace-cache-invalidation")]: "0",
        },
      }),
    ],
    [
      "an extra key",
      (receipt) => ({ generations: { ...receipt, Extra: "1" } }),
    ],
    [
      "a symbol key",
      (receipt) => ({ generations: { ...receipt, [Symbol("extra")]: "1" } }),
    ],
  ];

  for (const [name, options] of refused) {
    test(`refuse ${name}`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seed(storage);
      const exit = await run(storage, () => Effect.void, {
        generations: receipt,
        ...options(receipt),
      });
      expect(failureOf(exit).message).toBe(failures.scope);
      expect(storage.calls).toEqual([]);
    });
  }

  test("the grant retirement store refuses a queue removal, typed or not", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage);
    const attempts = [
      { publishing: all, action: "queue" },
      { publishing: [], action: "queue" },
      { remaining: all, action: "queue" },
      { publishing: all, action: "remove" },
      {
        publishing: all,
        action: "queue",
        retired: [queueOf(all[0] ?? second)],
      },
    ];
    for (const attempt of attempts) {
      const exit = await makePreviewGrantRetirementState({
        ...untyped<PreviewGrantRetirementStateOptions>(JSON.stringify(attempt)),
        prNumber,
        accessToken: Redacted.make(syntheticToken),
        request: storage.request,
        generations: receipt,
      }).pipe(
        Effect.scoped,
        Effect.provide(SecureRandom.layerWebCrypto),
        Effect.runPromiseExit
      );
      expect(failureOf(exit).message).toBe(failures.scope);
    }
    expect(storage.calls).toEqual([]);
  });
});

/** Runs `body` after planning every receipt row of the full stage. */
const planned = <A>(
  body: (
    state: Store,
    rows: Rows,
    storage: SyntheticStorage
  ) => Effect.Effect<A, StateStoreError>,
  {
    storage = syntheticStorage(bucket),
    remaining = all,
  }: {
    storage?: SyntheticStorage;
    remaining?: ReadonlyArray<PreviewQueueTopic>;
  } = {}
) => {
  const receipt = seed(storage, remaining);
  return run(
    storage,
    (state) =>
      planRows(state, receiptIds(remaining)).pipe(
        Effect.flatMap((rows) => body(state, rows, storage))
      ),
    { generations: receipt, remaining }
  ).then((exit) => ({ value: finished(exit), storage, receipt }));
};

const first = queueOf("workspace-cache-invalidation");
const sibling = queueOf("workspace-email-automation-unit");

/** After any refusal: nothing more is written, deleted or confirmed. */
const closedAfter = (state: Store, rows: Rows) =>
  Effect.gen(function* () {
    // The removable queue, the first one the plan read.
    const queue = [...rows.keys()].find((id) => queueIds.has(id)) ?? first;
    const write = yield* Effect.exit(markDeleting(state, rows, queue));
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

describe("row writes", () => {
  const refused: ReadonlyArray<
    [string, string, (row: ResourceState) => ResourceState]
  > = [
    [
      "a stable account row",
      previewAccountLogicalIds.api,
      (row) => ({ ...row }),
    ],
    [
      "a stable account row that loses a dependent",
      previewAccountLogicalIds.api,
      (row) => ({ ...row, downstream: [] }),
    ],
    [
      "a sibling queue as deleting",
      sibling,
      (row) => withStatus(row, "deleting"),
    ],
    [
      "the last queue as deleting",
      queueOf("workspace-reservation-hold-cleanup"),
      (row) => withStatus(row, "deleting"),
    ],
    ["the first queue as updated", first, (row) => withStatus(row, "updated")],
    ["the first queue unchanged", first, (row) => ({ ...row })],
    [
      "the first queue as deleting with a new dependent",
      first,
      (row) => ({ ...withStatus(row, "deleting"), downstream: ["Extra"] }),
    ],
    [
      "the first queue as deleting with new attributes",
      first,
      (row) => ({ ...withStatus(row, "deleting"), attr: { note: "moved" } }),
    ],
    [
      "the first queue as deleting with an interrupted marker",
      first,
      (row) => ({
        ...withStatus(row, "deleting"),
        propsIncomplete: true,
      }),
    ],
  ];

  for (const [name, id, edit] of refused) {
    test(`refuse ${name} and close`, async () => {
      const { value, storage } = await planned((state, rows) =>
        Effect.gen(function* () {
          const write = yield* Effect.exit(
            state.set({ ...rowRequest(id), value: edit(rowOf(rows, id)) })
          );
          return { write, after: yield* closedAfter(state, rows) };
        })
      );
      expect(failureOf(value.write).message).toBe(failures.scope);
      expectClosed(value.after);
      expect(storage.calls.filter((call) => call.method === "POST")).toEqual(
        storage.calls.filter(
          (call) =>
            call.method === "POST" &&
            call.url.searchParams.get("name") === leaseKey
        )
      );
    });
  }

  test("refuse a second deleting write and close", async () => {
    const { value, storage } = await planned((state, rows) =>
      Effect.gen(function* () {
        yield* markDeleting(state, rows, first);
        const again = yield* Effect.exit(markDeleting(state, rows, first));
        return { again, owns: yield* state.ownsRemoval() };
      })
    );
    expect(failureOf(value.again).message).toBe(failures.scope);
    expect(value.owns).toBe(false);
    expect(rowUploads(storage.calls, first)).toHaveLength(1);
  });

  test("refuse the first queue before it was read and close", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage);
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const write = yield* Effect.exit(
            state.set({
              ...rowRequest(first),
              value: withStatus(rowValue(first, []), "deleting"),
            })
          );
          return { write, owns: yield* state.ownsRemoval() };
        }),
      { generations: receipt }
    );
    const value = finished(exit);
    expect(failureOf(value.write).message).toBe(failures.scope);
    expect(value.owns).toBe(false);
    expect(rowUploads(storage.calls, first)).toEqual([]);
  });

  const unremovable: ReadonlyArray<
    [string, (row: ResourceState) => ResourceState]
  > = [
    [
      "an enqueuer grant still depends on it",
      (row) => ({
        ...row,
        downstream: [previewQueueEnqueuerLogicalId(first, "api")],
      }),
    ],
    [
      "it carries a binding",
      (row) => ({
        ...row,
        bindings: [{ sid: "synthetic", data: {} }],
      }),
    ],
    [
      "an interrupted adoption left its marker",
      (row) => ({ ...row, adoptionBlocked: "migrated-fqn" }),
    ],
    [
      "an interrupted create left its marker",
      (row) => ({ ...row, propsIncomplete: true }),
    ],
  ];

  for (const [name, edit] of unremovable) {
    test(`refuse to mark the first queue when ${name}`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seed(storage, all, prNumber, (id) => {
        const row = rowValue(id, downstreamOf(id));
        return id === first ? edit(row) : row;
      });
      const exit = await run(
        storage,
        (state) =>
          Effect.gen(function* () {
            const rows = yield* planRows(state, receiptIds(all));
            const write = yield* Effect.exit(markDeleting(state, rows, first));
            return { write, owns: yield* state.ownsRemoval() };
          }),
        { generations: receipt }
      );
      const value = finished(exit);
      expect(failureOf(value.write).message).toBe(failures.scope);
      expect(value.owns).toBe(false);
      expect(rowUploads(storage.calls, first)).toEqual([]);
    });
  }

  test("refuse stack output and rows outside the receipt", async () => {
    const removedEarlier = queueOf("workspace-cache-invalidation");
    const { value, storage } = await planned(
      (state, rows) =>
        Effect.gen(function* () {
          const output = yield* Effect.exit(
            state.setOutput({ ...stageRequest, value: { ok: true } })
          );
          const earlier = yield* Effect.exit(
            state.set({
              ...rowRequest(removedEarlier),
              value: withStatus(rowValue(removedEarlier, []), "deleting"),
            })
          );
          return { output, earlier, after: yield* closedAfter(state, rows) };
        }),
      { remaining: all.slice(1) }
    );
    expect(failureOf(value.output).message).toBe(failures.scope);
    expect(failureOf(value.earlier).message).toBe(failures.scope);
    expect(failureOf(value.after.write).message).toBe(failures.closed);
    expect(value.after.confirmed).toBeUndefined();
    expect(storage.objects.has(rowKeyOf(removedEarlier))).toBe(false);
  });

  test("close when another writer moved the first queue before its mark", async () => {
    const { value, storage } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        const moved = storage.put(
          rowKeyOf(first),
          storage.objects.get(rowKeyOf(first))?.text ?? ""
        );
        const write = yield* Effect.exit(markDeleting(state, rows, first));
        return { moved, write, owns: yield* state.ownsRemoval() };
      })
    );
    expect(failureOf(value.write).message).toBe(failures.conflict);
    expect(value.owns).toBe(false);
    expect(storage.objects.get(rowKeyOf(first))?.generation).toBe(
      value.moved.generation
    );
  });
});

describe("row deletes", () => {
  test("refuse a delete before the removal is confirmed and close", async () => {
    const { value, storage } = await planned((state, rows) =>
      Effect.gen(function* () {
        yield* markDeleting(state, rows, first);
        const owned = yield* state.ownsRemoval();
        const removal = yield* Effect.exit(state.delete(rowRequest(first)));
        return { owned, removal, after: yield* state.ownsRemoval() };
      })
    );
    expect(value.owned).toBe(true);
    expect(failureOf(value.removal).message).toBe(failures.scope);
    expect(value.after).toBe(false);
    expect(rowDeletes(storage.calls)).toEqual([]);
  });

  for (const [name, id] of [
    ["a sibling queue", sibling],
    ["a stable account", previewAccountLogicalIds.worker],
  ] as const) {
    test(`refuse a delete of ${name} even after confirmation`, async () => {
      const { value, storage } = await planned((state, rows) =>
        Effect.gen(function* () {
          yield* markDeleting(state, rows, first);
          const released = yield* state.confirmRemoval();
          const removal = yield* Effect.exit(state.delete(rowRequest(id)));
          const after = yield* Effect.exit(state.delete(rowRequest(first)));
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

  test("refuse a stage-wide delete", async () => {
    const { value, storage } = await planned((state, rows) =>
      Effect.gen(function* () {
        yield* markDeleting(state, rows, first);
        yield* state.confirmRemoval();
        const stage = yield* Effect.exit(state.deleteStack(stageRequest));
        return { stage, after: yield* closedAfter(state, rows) };
      })
    );
    expect(failureOf(value.stage).message).toBe(failures.scope);
    expect(rowDeletes(storage.calls)).toEqual([]);
    expect(storage.objects.has(rowKeyOf(first))).toBe(true);
    expect(value.after.confirmed).toBeUndefined();
  });

  for (const change of ["moved", "expired"]) {
    test(`never delete the queue after the confirmed lease has ${change}`, async () => {
      const { value, storage } = await planned((state, rows, storage) =>
        Effect.gen(function* () {
          yield* markDeleting(state, rows, first);
          expect(yield* state.confirmRemoval()).toBe(true);
          if (change === "moved") {
            storage.put(
              leaseKey,
              JSON.stringify({ token: "other", expiresAt: Date.now() + 60_000 })
            );
            return {
              removal: yield* Effect.exit(state.delete(rowRequest(first))),
              confirmed: state.confirmed(),
            };
          }
          // The renewal loop remains on its original clock.
          return yield* Effect.gen(function* () {
            yield* TestClock.setTime(Date.now() + 120_000);
            return {
              removal: yield* Effect.exit(state.delete(rowRequest(first))),
              confirmed: state.confirmed(),
            };
          }).pipe(Effect.provide(TestClock.layer()));
        })
      );
      expect(failureOf(value.removal).message).toBe(failures.changing);
      expect(value.confirmed).toBeUndefined();
      expect(rowDeletes(storage.calls)).toEqual([]);
      expect(storage.objects.has(rowKeyOf(first))).toBe(true);
    });
  }

  test("never delete the queue after another writer moved a sibling", async () => {
    const { value, storage } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        yield* markDeleting(state, rows, first);
        expect(yield* state.confirmRemoval()).toBe(true);
        storage.put(
          rowKeyOf(sibling),
          storage.objects.get(rowKeyOf(sibling))?.text ?? ""
        );
        return {
          removal: yield* Effect.exit(state.delete(rowRequest(first))),
          confirmed: state.confirmed(),
        };
      })
    );
    expect(failureOf(value.removal).message).toBe(failures.changing);
    expect(value.confirmed).toBeUndefined();
    expect(rowDeletes(storage.calls)).toEqual([]);
  });

  test("close when the queue moved after confirmation", async () => {
    const { value, storage } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        yield* markDeleting(state, rows, first);
        yield* state.confirmRemoval();
        const moved = storage.put(
          rowKeyOf(first),
          storage.objects.get(rowKeyOf(first))?.text ?? ""
        );
        const removal = yield* Effect.exit(state.delete(rowRequest(first)));
        return { moved, removal, confirmed: state.confirmed() };
      })
    );
    expect(failureOf(value.removal).message).toBeOneOf([
      failures.conflict,
      failures.changing,
    ]);
    expect(storage.objects.get(rowKeyOf(first))?.generation).toBe(
      value.moved.generation
    );
    expect(value.confirmed).toBeUndefined();
  });

  test("close on a failed delete and never retry it", async () => {
    const { value, storage } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        yield* markDeleting(state, rows, first);
        yield* state.confirmRemoval();
        storage.intercept((call) =>
          call.method === "DELETE" &&
          decodeURIComponent(call.url.pathname).endsWith(`/${first}.json`)
            ? new Response("unavailable", { status: 503 })
            : undefined
        );
        const failed = yield* Effect.exit(state.delete(rowRequest(first)));
        storage.intercept(undefined);
        const again = yield* Effect.exit(state.delete(rowRequest(first)));
        return { failed, again, confirmed: state.confirmed() };
      })
    );
    expect(failureOf(value.failed).message).toBe(failures.undeletable);
    expect(failureOf(value.again).message).toBe(failures.closed);
    expect(value.confirmed).toBeUndefined();
    expect(rowDeletes(storage.calls)).toHaveLength(1);
    expect(storage.objects.has(rowKeyOf(first))).toBe(true);
  });
});

describe("the removal checks", () => {
  test("require every other row to have been read", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage);
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(state, [first]);
          yield* markDeleting(state, rows, first);
          const partial = yield* state.ownsRemoval();
          yield* planRows(state, receiptIds(all));
          return { partial, owned: yield* state.ownsRemoval() };
        }),
      { generations: receipt }
    );
    expect(finished(exit)).toEqual({ partial: false, owned: true });
  });

  test("deny the removal after the lease moved to another deploy", async () => {
    const { value } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        yield* markDeleting(state, rows, first);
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
    const { value } = await planned((state, rows) =>
      Effect.gen(function* () {
        yield* markDeleting(state, rows, first);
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
      "a leftover enqueuer grant",
      (storage) => {
        const grant = previewQueueEnqueuerLogicalId(first, "api");
        storage.put(rowKeyOf(grant), JSON.stringify(rowValue(grant, [])));
      },
      failures.foreign,
    ],
    [
      "a missing sibling",
      (storage) => storage.objects.delete(rowKeyOf(sibling)),
      failures.changing,
    ],
    [
      "a rewritten stable row",
      (storage) =>
        storage.put(
          rowKeyOf(previewAccountLogicalIds.api),
          storage.objects.get(rowKeyOf(previewAccountLogicalIds.api))?.text ??
            ""
        ),
      failures.changing,
    ],
  ];

  for (const [name, change, message] of stageChanges) {
    test(`fail and close for ${name}`, async () => {
      const { value } = await planned((state, rows, storage) =>
        Effect.gen(function* () {
          yield* markDeleting(state, rows, first);
          change(storage);
          const owned = yield* Effect.exit(state.ownsRemoval());
          return { owned, after: yield* closedAfter(state, rows) };
        })
      );
      expect(failureOf(value.owned).message).toBe(message);
      expect(value.after.confirmed).toBeUndefined();
      expect(value.after.confirm).not.toEqual(Exit.succeed(true));
    });
  }
});

describe("row reads", () => {
  const pending: ReadonlyArray<
    [string, (row: ResourceState) => ResourceState]
  > = [
    ["a queue still deleting", (row) => withStatus(row, "deleting")],
    ["a queue being updated", (row) => withStatus(row, "updated")],
    [
      "a queue still creating",
      (row) => untyped(JSON.stringify({ ...row, status: "creating" })),
    ],
    ["a row of another logical ID", (row) => ({ ...row, fqn: "Other" })],
  ];

  for (const [name, edit] of pending) {
    test(`fail and close for ${name}`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seed(storage, all, prNumber, (id) => {
        const row = rowValue(id, downstreamOf(id));
        return id === first ? edit(row) : row;
      });
      const exit = await run(
        storage,
        (state) =>
          Effect.gen(function* () {
            const read = yield* Effect.exit(state.get(rowRequest(first)));
            return { read, owns: yield* state.ownsRemoval() };
          }),
        { generations: receipt }
      );
      const value = finished(exit);
      expect(failureOf(value.read).message).toBe(failures.malformed);
      expect(value.owns).toBe(false);
      expect(rowUploads(storage.calls, first)).toEqual([]);
    });
  }

  test("fail and close when a receipt generation is stale", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage);
    storage.put(
      rowKeyOf(sibling),
      storage.objects.get(rowKeyOf(sibling))?.text ?? ""
    );
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const read = yield* Effect.exit(state.get(rowRequest(first)));
          return { read, owns: yield* state.ownsRemoval() };
        }),
      { generations: receipt }
    );
    const value = finished(exit);
    expect(failureOf(value.read).message).toBe(failures.changing);
    expect(value.owns).toBe(false);
  });
});
