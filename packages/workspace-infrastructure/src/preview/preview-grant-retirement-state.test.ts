import { describe, expect, test } from "bun:test";
import {
  previewFoundationLogicalIds as foundationIds,
  previewAccountLogicalIds,
  previewAdmissionGrants,
  previewEnvironmentResources,
  previewEnvironmentState,
  previewInitialServiceDependents,
  previewQueueEnqueuerLogicalId,
  previewQueueEnqueuers,
  previewQueueLogicalIds,
  previewQueueTopics,
  previewClosedServiceLogicalIds as serviceIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Alchemy from "alchemy";
import { resolveUpstream } from "alchemy/Output";
import type {
  DeletingResourceState,
  ResourceState,
  UpdatedResourceState,
} from "alchemy/State/ResourceState";
import { type StateService, StateStoreError } from "alchemy/State/State";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { evaluate } from "../stack-evaluation.test-utils";
import { scope as environmentScope } from "./preview-environment.test-utils";
import {
  declarePreviewEnvironmentQueues,
  type PreviewQueueTopic,
} from "./preview-environment-queues";
import {
  previewGrantRetirementStateFailures as failures,
  makePreviewGrantRetirementState,
  type PreviewGrantRetirementChecks,
  type PreviewGrantRetirementStateOptions,
} from "./preview-grant-retirement-state";
import {
  type SyntheticCall,
  type SyntheticStorage,
  syntheticStorage,
  syntheticToken,
} from "./preview-registry-state.test-utils";

const prNumber = 1878;
const bucket = previewEnvironmentState.bucket;
const stack = previewEnvironmentState.stack;
const accountApi = previewAccountLogicalIds.api;
const accountWorker = previewAccountLogicalIds.worker;

const stageOf = (pr: number) =>
  previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: pr,
  }).environment_id;
const prefixOf = (pr = prNumber) => `${stack}/${stageOf(pr)}/`;
const rowKeyOf = (logicalId: string, pr = prNumber) =>
  `${prefixOf(pr)}${logicalId}.json`;
const leaseKey = `${prefixOf()}__lease__.json`;
const stageRequest = { stack, stage: stageOf(prNumber) };
const rowRequest = (logicalId: string) => ({ ...stageRequest, fqn: logicalId });

const grantsOf = (topic: PreviewQueueTopic) =>
  previewQueueEnqueuers[topic].map((enqueuer) =>
    previewQueueEnqueuerLogicalId(previewQueueLogicalIds[topic], enqueuer)
  );

// Each grant's upstream rows, as Alchemy's plan derives them from props.
const grantUpstream = await (async () => {
  const env = environmentScope(prNumber);
  const { exit, resources } = await evaluate(
    declarePreviewEnvironmentQueues({ prNumber, mode: "publishing" }).pipe(
      Effect.provideService(Alchemy.Stage, env.environment_id)
    ),
    { name: stack, stage: env.environment_id }
  );
  if (exit._tag !== "Success") throw new Error("Declaration failed");
  const allGrants = new Set(previewQueueTopics.flatMap(grantsOf));
  return new Map(
    Object.entries(resources)
      .filter(([id]) => allGrants.has(id))
      .map(([id, entry]) => [
        id,
        Object.keys(resolveUpstream(entry.Props)).filter((up) => up !== id),
      ])
  );
})();

const all = [...previewQueueTopics];

/** The receipt's logical IDs while `publishing` publishes. */
const receiptIds = (publishing: ReadonlyArray<PreviewQueueTopic>) => [
  ...foundationIds,
  ...serviceIds,
  ...publishing.flatMap(grantsOf),
];

/** Each row's dependents in a stage where `publishing` publishes. */
const downstreamOf = (
  id: string,
  publishing: ReadonlyArray<PreviewQueueTopic>
) => [
  ...(previewInitialServiceDependents[id] ?? []).filter((dependent) =>
    serviceIds.includes(dependent)
  ),
  ...publishing
    .flatMap(grantsOf)
    .filter((grant) => grantUpstream.get(grant)?.includes(id)),
];

/** A `created` row as Alchemy's Apply persists it. */
const rowValue = (
  logicalId: string,
  downstream: ReadonlyArray<string>
): ResourceState => ({
  status: "created",
  namespace: undefined,
  fqn: logicalId,
  logicalId,
  instanceId: `synthetic-${logicalId}`,
  resourceType: "Synthetic.Preview",
  providerVersion: 0,
  downstream: [...downstream],
  bindings: [],
  props: { note: logicalId },
  attr: { note: logicalId },
  removalPolicy: "destroy",
  providerMode: "live",
});

const seed = (
  storage: SyntheticStorage,
  publishing: ReadonlyArray<PreviewQueueTopic> = all,
  pr = prNumber
) =>
  Object.fromEntries(
    receiptIds(publishing).map((id) => [
      id,
      storage.put(
        rowKeyOf(id, pr),
        JSON.stringify(rowValue(id, downstreamOf(id, publishing)))
      ).generation,
    ])
  );

type Store = StateService & PreviewGrantRetirementChecks;

const run = <A>(
  storage: SyntheticStorage,
  body: (state: Store) => Effect.Effect<A, StateStoreError>,
  options: Partial<PreviewGrantRetirementStateOptions> = {}
) =>
  Effect.gen(function* () {
    const state = yield* makePreviewGrantRetirementState({
      prNumber,
      accessToken: Redacted.make(syntheticToken),
      request: storage.request,
      generations: {},
      publishing: all,
      action: "queue",
      ...options,
    });
    return yield* body(state);
  }).pipe(
    Effect.scoped,
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.runPromiseExit
  );

const finished = <A, E>(exit: Exit.Exit<A, E>) => {
  if (!Exit.isSuccess(exit)) {
    throw new Error(`Expected the run to finish: ${Cause.pretty(exit.cause)}`);
  }
  return exit.value;
};

const failureOf = <A, E>(exit: Exit.Exit<A, E> | undefined) => {
  if (exit === undefined || !Exit.isFailure(exit)) {
    throw new Error("Expected a failure");
  }
  const error = Cause.findErrorOption(exit.cause);
  if (error._tag !== "Some" || !(error.value instanceof StateStoreError)) {
    throw new Error("Expected a state store failure");
  }
  return error.value;
};

/** Reads every receipt row, as Alchemy's plan does. */
const planRows = (state: StateService, ids: ReadonlyArray<string>) =>
  Effect.forEach(ids, (id) => state.get(rowRequest(id)), {
    concurrency: "unbounded",
  }).pipe(
    Effect.map(
      (rows) =>
        new Map(
          rows.flatMap((row) =>
            row && row.kind !== "action" ? [[row.logicalId, row] as const] : []
          )
        )
    )
  );

type Rows = ReadonlyMap<string, ResourceState>;

const rowOf = (rows: Rows, id: string) => {
  const row = rows.get(id);
  if (!row) throw new Error(`missing row ${id}`);
  return row;
};

/** `row`, a `created` row, in another status and otherwise unchanged. */
const withStatus = (
  row: ResourceState,
  status: "deleting" | "updated"
): ResourceState => {
  if (row.status !== "created") throw new Error("expected a created row");
  const { status: _, ...rest } = row;
  if (status === "updated") {
    const updated: UpdatedResourceState = { ...rest, status };
    return updated;
  }
  const deleting: DeletingResourceState = { ...rest, status };
  return deleting;
};

/** A value outside its declared type, as a corrupted caller could send it. */
const untyped = <A>(json: string): A => JSON.parse(json);

/** The rows whose `downstream` loses a retired grant. */
const retainedOf = (retired: ReadonlyArray<string>, rows: Rows) =>
  [...rows.values()].filter((row) =>
    row.downstream.some((edge) => retired.includes(edge))
  );

/** Apply's noop commits: each retained row with the plan's downstream. */
const commitRetained = (
  state: StateService,
  rows: Rows,
  retired: ReadonlyArray<string>
) =>
  Effect.forEach(
    retainedOf(retired, rows),
    (row) =>
      state.set({
        ...rowRequest(row.logicalId),
        value: {
          ...row,
          downstream: row.downstream.filter((edge) => !retired.includes(edge)),
        },
      }),
    { concurrency: "unbounded", discard: true }
  );

/** Apply's garbage collection: each retired row as `deleting`, together. */
const markDeleting = (
  state: StateService,
  rows: Rows,
  retired: ReadonlyArray<string>
) =>
  Effect.forEach(
    retired,
    (id) =>
      state.set({
        ...rowRequest(id),
        value: withStatus(rowOf(rows, id), "deleting"),
      }),
    { concurrency: "unbounded", discard: true }
  );

const deleteRows = (state: StateService, retired: ReadonlyArray<string>) =>
  Effect.forEach(retired, (id) => state.delete(rowRequest(id)), {
    concurrency: "unbounded",
    discard: true,
  });

const rowUploads = (calls: ReadonlyArray<SyntheticCall>, id: string) =>
  calls
    .filter(
      (call) =>
        call.method === "POST" &&
        call.url.searchParams.get("name") === rowKeyOf(id)
    )
    .map((call) => call.url.searchParams.get("ifGenerationMatch"));

const rowDeletes = (calls: ReadonlyArray<SyntheticCall>) =>
  calls.filter(
    (call) =>
      call.method === "DELETE" &&
      !decodeURIComponent(call.url.pathname).endsWith("__lease__.json")
  );

/** Every request stays inside the PR's stage, authorized and conditional. */
const expectConfined = (
  calls: ReadonlyArray<SyntheticCall>,
  ids: ReadonlyArray<string>
) => {
  const objectPath = `/storage/v1/b/${bucket}/o`;
  const keys = [...ids.map((id) => rowKeyOf(id)), leaseKey];
  for (const { method, url, init } of calls) {
    expect(url.origin).toBe("https://storage.googleapis.com");
    expect(new Headers(init.headers).get("authorization")).toBe(
      `Bearer ${syntheticToken}`
    );
    expect(init.redirect).toBe("error");
    if (method === "GET" && url.pathname === objectPath) {
      expect(url.searchParams.get("prefix")).toBe(prefixOf());
      expect(url.searchParams.get("maxResults")).toBe(String(ids.length + 2));
    } else if (method === "POST") {
      expect(url.pathname).toBe(`/upload${objectPath}`);
      expect(keys).toContain(url.searchParams.get("name") ?? "");
      expect(url.searchParams.get("ifGenerationMatch")).toMatch(
        /^(0|[1-9][0-9]*)$/
      );
    } else {
      expect(["GET", "DELETE"]).toContain(method);
      const key = decodeURIComponent(url.pathname.slice(objectPath.length + 1));
      expect(keys).toContain(key);
      expect(
        url.searchParams.get(
          method === "DELETE" ? "ifGenerationMatch" : "generation"
        )
      ).toMatch(/^[1-9][0-9]*$/);
    }
  }
};

/** Plans, commits the retained edges and marks the retired rows. */
const prepare = (
  state: Store,
  ids: ReadonlyArray<string>,
  retired: ReadonlyArray<string>
) =>
  Effect.gen(function* () {
    const rows = yield* planRows(state, ids);
    yield* commitRetained(state, rows, retired);
    yield* markDeleting(state, rows, retired);
    return rows;
  });

const cacheGrants = grantsOf("workspace-cache-invalidation");

describe("the declaration the store relies on", () => {
  test("wires each enqueuer grant only to its queue and its runtime account", () => {
    for (const topic of previewQueueTopics) {
      for (const enqueuer of previewQueueEnqueuers[topic]) {
        expect(
          grantUpstream
            .get(
              previewQueueEnqueuerLogicalId(
                previewQueueLogicalIds[topic],
                enqueuer
              )
            )
            ?.sort()
        ).toEqual(
          [
            previewQueueLogicalIds[topic],
            previewAccountLogicalIds[enqueuer],
          ].sort()
        );
      }
    }
  });
});

describe("retiring the first publishing topic", () => {
  const cases: ReadonlyArray<
    [string, ReadonlyArray<PreviewQueueTopic>, ReadonlyArray<string>]
  > = [
    [
      "both runtimes' grants",
      all,
      [
        previewQueueLogicalIds["workspace-cache-invalidation"],
        accountApi,
        accountWorker,
      ],
    ],
    [
      "the worker's only grant",
      ["workspace-email-automation-unit", "workspace-paid-fulfillment"],
      [
        previewQueueLogicalIds["workspace-email-automation-unit"],
        accountWorker,
      ],
    ],
    [
      "the API's only grant, of the last topic",
      ["workspace-reservation-hold-cleanup"],
      [
        previewQueueLogicalIds["workspace-reservation-hold-cleanup"],
        accountApi,
      ],
    ],
  ];

  for (const [name, publishing, retainedIds] of cases) {
    test(`drops ${name} and confirms every surviving row`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seed(storage, publishing);
      const ids = receiptIds(publishing);
      const [first] = publishing;
      if (!first) throw new Error("no topic");
      const retired = grantsOf(first);
      const exit = await run(
        storage,
        (state) =>
          Effect.gen(function* () {
            const listed = yield* state.list(stageRequest);
            const rows = yield* planRows(state, ids);
            const beforeCommits = yield* state.ownsRemoval();
            yield* commitRetained(state, rows, retired);
            const beforeMarks = yield* state.ownsRemoval();
            yield* markDeleting(state, rows, retired);
            const owned = yield* state.ownsRemoval();
            const early = state.confirmed();
            const released = yield* state.confirmRemoval();
            const marked = Object.fromEntries(
              retired.map((id) => [
                id,
                storage.objects.get(rowKeyOf(id))?.generation,
              ])
            );
            yield* deleteRows(state, retired);
            const after = yield* state.ownsRemoval();
            // Alchemy's garbage collection lists and reads again.
            const relisted = yield* state.list(stageRequest);
            yield* planRows(state, relisted);
            return {
              listed,
              beforeCommits,
              beforeMarks,
              owned,
              early,
              released,
              marked,
              after,
              confirmed: state.confirmed(),
            };
          }),
        { generations: receipt, publishing }
      );
      const value = finished(exit);
      expect([...value.listed].sort()).toEqual([...ids].sort());
      expect(value.beforeCommits).toBe(false);
      expect(value.beforeMarks).toBe(false);
      expect(value.owned).toBe(true);
      expect(value.early).toBeUndefined();
      expect(value.released).toBe(true);
      expect(value.after).toBe(false);
      const surviving = ids.filter((id) => !retired.includes(id));
      expect(Object.isFrozen(value.confirmed)).toBe(true);
      expect(value.confirmed).toEqual(
        Object.fromEntries(
          surviving.map((id) => [
            id,
            storage.objects.get(rowKeyOf(id))?.generation ?? "",
          ])
        )
      );
      expect(
        ids.filter((id) => rowUploads(storage.calls, id).length > 0).sort()
      ).toEqual([...retainedIds, ...retired].sort());
      for (const id of [...retainedIds, ...retired]) {
        expect(rowUploads(storage.calls, id)).toEqual([receipt[id] ?? ""]);
      }
      for (const id of surviving) {
        const stored = JSON.parse(
          storage.objects.get(rowKeyOf(id))?.text ?? ""
        );
        expect(
          stored.downstream.some((edge: string) => retired.includes(edge))
        ).toBe(false);
        expect(stored.status).toBe("created");
        if (!retainedIds.includes(id)) {
          expect(value.confirmed?.[id]).toBe(receipt[id]);
        }
      }
      for (const id of retainedIds) {
        const stored = JSON.parse(
          storage.objects.get(rowKeyOf(id))?.text ?? ""
        );
        expect(stored).toEqual(
          JSON.parse(
            JSON.stringify(
              rowValue(
                id,
                downstreamOf(id, publishing).filter(
                  (edge) => !retired.includes(edge)
                )
              )
            )
          )
        );
      }
      for (const id of retired) {
        expect(storage.objects.has(rowKeyOf(id))).toBe(false);
      }
      expect(
        rowDeletes(storage.calls)
          .map((call) => call.url.searchParams.get("ifGenerationMatch"))
          .sort()
      ).toEqual(retired.map((id) => value.marked[id] ?? "").sort());
      expect(storage.objects.has(leaseKey)).toBe(false);
      expectConfined(storage.calls, ids);
    });
  }

  test("leaves another PR's stage untouched", async () => {
    const storage = syntheticStorage(bucket);
    const other = 1879;
    seed(storage, all, other);
    const otherObjects = [...storage.objects].filter(([key]) =>
      key.startsWith(prefixOf(other))
    );
    const receipt = seed(storage);
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          yield* prepare(state, receiptIds(all), cacheGrants);
          yield* state.confirmRemoval();
          yield* deleteRows(state, cacheGrants);
          return state.confirmed();
        }),
      { generations: receipt }
    );
    expect(finished(exit)).toBeDefined();
    expect(
      [...storage.objects].filter(([key]) => key.startsWith(prefixOf(other)))
    ).toEqual(otherObjects);
    expectConfined(storage.calls, receiptIds(all));
  });
});

describe("before any request", () => {
  const refused: ReadonlyArray<
    [
      string,
      (
        receipt: Record<string, string>
      ) => Partial<PreviewGrantRetirementStateOptions>,
    ]
  > = [
    ["a PR number that is not positive", () => ({ prNumber: 0 })],
    ["a fractional PR number", () => ({ prNumber: 1.5 })],
    [
      "a token that is not redacted",
      () => ({ accessToken: untyped(JSON.stringify(syntheticToken)) }),
    ],
    ["an unknown withdrawal", () => ({ action: untyped('"service"') })],
    ["a queue receipt used to stop the API", () => ({ action: "api" })],
    [
      "a queue receipt used to withdraw the frontend",
      () => ({ action: "frontend" }),
    ],
    [
      "a frontend grant on a closed stage",
      (receipt) => ({
        generations: {
          ...receipt,
          [previewAdmissionGrants.frontend.logicalId]: "52",
        },
      }),
    ],
    [
      "an API permission on a closed stage",
      (receipt) => ({
        generations: {
          ...receipt,
          [previewAdmissionGrants.api.logicalId]: "53",
        },
      }),
    ],
    ["a missing transport", () => ({ request: untyped("null") })],
    ["no publishing topic", () => ({ publishing: [] })],
    [
      "topics out of canonical order",
      () => ({
        publishing: [
          "workspace-email-automation-unit",
          "workspace-cache-invalidation",
        ],
      }),
    ],
    [
      "a repeated topic",
      () => ({
        publishing: [
          "workspace-cache-invalidation",
          "workspace-cache-invalidation",
        ],
      }),
    ],
    [
      "an unknown topic",
      () => ({ publishing: untyped('["workspace-unknown"]') }),
    ],
    [
      "a list with a hole",
      () => {
        const sparse: Array<PreviewQueueTopic> = [];
        sparse[1] = "workspace-cache-invalidation";
        return { publishing: sparse };
      },
    ],
    [
      "a publishing value that is not a list",
      () => ({ publishing: untyped('"workspace-cache-invalidation"') }),
    ],
    ["no generations", () => ({ generations: untyped("null") })],
    [
      "a missing generation",
      ({ [accountApi]: _, ...rest }) => ({ generations: rest }),
    ],
    [
      "the grant of a topic that no longer publishes",
      (receipt) => ({
        generations: receipt,
        publishing: all.slice(1),
      }),
    ],
    [
      "a generation that is not canonical",
      (receipt) => ({ generations: { ...receipt, [accountApi]: "01" } }),
    ],
    [
      "an extra key",
      (receipt) => ({ generations: { ...receipt, Extra: "1" } }),
    ],
    [
      "a symbol key",
      (receipt) => ({
        generations: { ...receipt, [Symbol("extra")]: "1" },
      }),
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
});

/** Runs `body` after planning every receipt row of the full stage. */
const planned = <A>(
  body: (
    state: Store,
    rows: Rows,
    storage: SyntheticStorage
  ) => Effect.Effect<A, StateStoreError>,
  storage = syntheticStorage(bucket)
) => {
  const receipt = seed(storage);
  return run(
    storage,
    (state) =>
      planRows(state, receiptIds(all)).pipe(
        Effect.flatMap((rows) => body(state, rows, storage))
      ),
    { generations: receipt }
  ).then((exit) => ({ value: finished(exit), storage, receipt }));
};

/** After any refusal: nothing more is written, deleted or confirmed. */
const closedAfter = (state: Store, rows: Rows) =>
  Effect.gen(function* () {
    const write = yield* Effect.exit(
      state.set({
        ...rowRequest(cacheGrants[0] ?? ""),
        value: withStatus(rowOf(rows, cacheGrants[0] ?? ""), "deleting"),
      })
    );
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
  const queue = previewQueueLogicalIds["workspace-cache-invalidation"];
  const [grantApi = "", grantWorker = ""] = cacheGrants;
  const refused: ReadonlyArray<
    [string, string, (row: ResourceState) => ResourceState, boolean?]
  > = [
    [
      "a stable row",
      previewQueueLogicalIds["workspace-paid-fulfillment"],
      (row) => ({ ...row }),
    ],
    [
      "a stable row that loses a grant edge",
      previewQueueLogicalIds["workspace-paid-fulfillment"],
      (row) => ({ ...row, downstream: [] }),
    ],
    [
      "a queue row that keeps one retired edge",
      queue,
      (row) => ({
        ...row,
        downstream: row.downstream.filter((edge) => edge !== grantApi),
      }),
    ],
    [
      "an account row that also loses a surviving grant edge",
      accountApi,
      (row) => ({
        ...row,
        downstream: row.downstream.filter(
          (edge) =>
            edge !== grantApi &&
            !grantsOf("workspace-paid-fulfillment").includes(edge)
        ),
      }),
    ],
    [
      "an account row that also loses a service edge",
      accountApi,
      (row) => ({
        ...row,
        downstream: row.downstream.filter(
          (edge) => edge !== grantApi && !serviceIds.includes(edge)
        ),
      }),
    ],
    [
      "an account row that loses another runtime's edge",
      accountApi,
      (row) => ({
        ...row,
        downstream: row.downstream.filter((edge) => edge !== grantWorker),
      }),
    ],
    [
      "a retained row that gains an edge",
      queue,
      (row) => ({
        ...row,
        downstream: [
          ...row.downstream.filter((edge) => !cacheGrants.includes(edge)),
          accountApi,
        ],
      }),
    ],
    [
      "a retained row with a duplicated edge",
      accountApi,
      (row) => {
        const kept = row.downstream.filter((edge) => edge !== grantApi);
        return { ...row, downstream: [...kept, kept[0] ?? ""] };
      },
    ],
    [
      "a retained row with a changed prop",
      queue,
      (row) => ({
        ...row,
        props: { note: "other" },
        downstream: row.downstream.filter(
          (edge) => !cacheGrants.includes(edge)
        ),
      }),
    ],
    [
      "a retained row with a changed status",
      queue,
      (row) => ({
        ...withStatus(row, "updated"),
        downstream: row.downstream.filter(
          (edge) => !cacheGrants.includes(edge)
        ),
      }),
    ],
    [
      "a retired row before the retained edges are committed",
      grantApi,
      (row) => withStatus(row, "deleting"),
      false,
    ],
    [
      "a retired row with a changed field",
      grantApi,
      (row) => ({ ...withStatus(row, "deleting"), removalPolicy: "retain" }),
    ],
    [
      "a retired row in another status",
      grantApi,
      (row) => withStatus(row, "updated"),
    ],
    [
      "a surviving grant row as deleting",
      grantsOf("workspace-paid-fulfillment")[0] ?? "",
      (row) => withStatus(row, "deleting"),
    ],
  ];

  for (const [name, id, edit, committed = true] of refused) {
    test(`refuse ${name} and close`, async () => {
      const { value, storage } = await planned((state, rows, storage) =>
        Effect.gen(function* () {
          if (committed) yield* commitRetained(state, rows, cacheGrants);
          const uploads = storage.calls.length;
          const write = yield* Effect.exit(
            state.set({ ...rowRequest(id), value: edit(rowOf(rows, id)) })
          );
          const sent = storage.calls.length - uploads;
          return { write, sent, after: yield* closedAfter(state, rows) };
        })
      );
      expect(failureOf(value.write).message).toBe(failures.scope);
      expect(value.sent).toBe(0);
      expectClosed(value.after);
      expect(rowDeletes(storage.calls)).toEqual([]);
    });
  }

  test("refuse a second write of a retained row and close", async () => {
    const { value } = await planned((state, rows) =>
      Effect.gen(function* () {
        yield* commitRetained(state, rows, cacheGrants);
        const again = yield* Effect.exit(
          commitRetained(state, rows, cacheGrants)
        );
        return { again, after: yield* closedAfter(state, rows) };
      })
    );
    expect(failureOf(value.again).message).toBe(failures.scope);
    expectClosed(value.after);
  });

  test("refuse a second deleting write and close", async () => {
    const { value } = await planned((state, rows) =>
      Effect.gen(function* () {
        yield* commitRetained(state, rows, cacheGrants);
        yield* markDeleting(state, rows, cacheGrants);
        const again = yield* Effect.exit(
          markDeleting(state, rows, cacheGrants.slice(0, 1))
        );
        return { again, confirmed: state.confirmed() };
      })
    );
    expect(failureOf(value.again).message).toBe(failures.scope);
    expect(value.confirmed).toBeUndefined();
  });

  test("refuse a row that was never read and close", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage);
    const exit = await run(
      storage,
      (state) =>
        Effect.exit(
          state.set({
            ...rowRequest(accountApi),
            value: rowValue(accountApi, []),
          })
        ),
      { generations: receipt }
    );
    expect(failureOf(finished(exit)).message).toBe(failures.scope);
    expect(rowUploads(storage.calls, accountApi)).toEqual([]);
  });

  test("refuse stack output and rows outside the receipt", async () => {
    const { value, storage } = await planned((state, rows) =>
      Effect.gen(function* () {
        const output = yield* Effect.exit(
          state.setOutput({ ...stageRequest, value: { ok: true } })
        );
        return { output, after: yield* closedAfter(state, rows) };
      })
    );
    expect(failureOf(value.output).message).toBe(failures.scope);
    expectClosed(value.after);
    const foreign = await planned((state, rows) =>
      Effect.gen(function* () {
        const write = yield* Effect.exit(
          state.set({
            ...rowRequest("PreviewEnvironmentUnknown"),
            value: rowValue("PreviewEnvironmentUnknown", []),
          })
        );
        return { write, after: yield* closedAfter(state, rows) };
      })
    );
    expect(failureOf(foreign.value.write).message).toBe(failures.scope);
    expectClosed(foreign.value.after);
    for (const calls of [storage.calls, foreign.storage.calls]) {
      expect(
        calls.filter(
          (call) =>
            call.method === "POST" &&
            call.url.searchParams.get("name") !== leaseKey
        )
      ).toEqual([]);
    }
  });

  test("close when another writer moved a retained row first", async () => {
    const queue = previewQueueLogicalIds["workspace-cache-invalidation"];
    const { value, storage, receipt } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        const moved = storage.put(
          rowKeyOf(queue),
          storage.objects.get(rowKeyOf(queue))?.text ?? ""
        );
        const commit = yield* Effect.exit(
          commitRetained(state, rows, cacheGrants)
        );
        return { moved, commit, after: yield* closedAfter(state, rows) };
      })
    );
    expect(failureOf(value.commit).message).toBeOneOf([
      failures.conflict,
      failures.changing,
      failures.closed,
    ]);
    expect(rowUploads(storage.calls, queue)).toEqual([receipt[queue] ?? ""]);
    expect(storage.objects.get(rowKeyOf(queue))?.generation).toBe(
      value.moved.generation
    );
    expectClosed(value.after);
  });

  test("close on a failed upload and never retry it", async () => {
    const queue = previewQueueLogicalIds["workspace-cache-invalidation"];
    const { value, storage } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        storage.intercept((call) =>
          call.method === "POST" &&
          call.url.searchParams.get("name") === rowKeyOf(queue)
            ? new Response("unavailable", { status: 503 })
            : undefined
        );
        const commit = yield* Effect.exit(
          state.set({
            ...rowRequest(queue),
            value: {
              ...rowOf(rows, queue),
              downstream: rowOf(rows, queue).downstream.filter(
                (edge) => !cacheGrants.includes(edge)
              ),
            },
          })
        );
        storage.intercept(undefined);
        return { commit, after: yield* closedAfter(state, rows) };
      })
    );
    expect(failureOf(value.commit).message).toBe(failures.unwritable);
    expect(rowUploads(storage.calls, queue)).toHaveLength(1);
    expectClosed(value.after);
  });

  test("close on an upload without a clear answer", async () => {
    const { value } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        storage.intercept((call) =>
          call.method === "POST" &&
          call.url.searchParams.get("name") !== leaseKey
            ? new Response("{}", { status: 200 })
            : undefined
        );
        const commit = yield* Effect.exit(
          commitRetained(state, rows, cacheGrants)
        );
        storage.intercept(undefined);
        return { commit, after: yield* closedAfter(state, rows) };
      })
    );
    expect(failureOf(value.commit).message).toBeOneOf([
      failures.unwritable,
      failures.closed,
    ]);
    expectClosed(value.after);
  });
});

describe("row deletes", () => {
  test("refuse a delete before the removal is confirmed and close", async () => {
    const { value, storage } = await planned((state, rows) =>
      Effect.gen(function* () {
        yield* commitRetained(state, rows, cacheGrants);
        yield* markDeleting(state, rows, cacheGrants);
        const owned = yield* state.ownsRemoval();
        const early = yield* Effect.exit(deleteRows(state, cacheGrants));
        return { owned, early, after: yield* closedAfter(state, rows) };
      })
    );
    expect(value.owned).toBe(true);
    expect(failureOf(value.early).message).toBeOneOf([
      failures.scope,
      failures.closed,
    ]);
    expect(rowDeletes(storage.calls)).toEqual([]);
    for (const id of cacheGrants) {
      expect(storage.objects.has(rowKeyOf(id))).toBe(true);
    }
    expectClosed(value.after);
  });

  const others: ReadonlyArray<[string, string]> = [
    ["a stable row", previewQueueLogicalIds["workspace-paid-fulfillment"]],
    ["a retained row", accountApi],
    ["a surviving grant row", grantsOf("workspace-paid-fulfillment")[0] ?? ""],
  ];
  for (const [name, id] of others) {
    test(`refuse a delete of ${name} even after confirmation`, async () => {
      const { value, storage } = await planned((state, rows) =>
        Effect.gen(function* () {
          yield* commitRetained(state, rows, cacheGrants);
          yield* markDeleting(state, rows, cacheGrants);
          const released = yield* state.confirmRemoval();
          const removal = yield* Effect.exit(state.delete(rowRequest(id)));
          const retired = yield* Effect.exit(deleteRows(state, cacheGrants));
          return { released, removal, retired, confirmed: state.confirmed() };
        })
      );
      expect(value.released).toBe(true);
      expect(failureOf(value.removal).message).toBe(failures.scope);
      expect(failureOf(value.retired).message).toBe(failures.closed);
      expect(value.confirmed).toBeUndefined();
      expect(rowDeletes(storage.calls)).toEqual([]);
      expect(storage.objects.has(rowKeyOf(id))).toBe(true);
    });
  }

  test("refuse a stage-wide delete", async () => {
    const { value, storage } = await planned((state, rows) =>
      Effect.gen(function* () {
        yield* commitRetained(state, rows, cacheGrants);
        yield* markDeleting(state, rows, cacheGrants);
        yield* state.confirmRemoval();
        const stage = yield* Effect.exit(state.deleteStack(stageRequest));
        return { stage, after: yield* closedAfter(state, rows) };
      })
    );
    expect(failureOf(value.stage).message).toBe(failures.scope);
    expect(rowDeletes(storage.calls)).toEqual([]);
    expectClosed(value.after);
  });

  test("close on a failed delete and never retry it", async () => {
    const [first = "", second = ""] = cacheGrants;
    const { value, storage } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        yield* commitRetained(state, rows, cacheGrants);
        yield* markDeleting(state, rows, cacheGrants);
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
        const other = yield* Effect.exit(state.delete(rowRequest(second)));
        return { failed, again, other, confirmed: state.confirmed() };
      })
    );
    expect(failureOf(value.failed).message).toBe(failures.undeletable);
    expect(failureOf(value.again).message).toBe(failures.closed);
    expect(failureOf(value.other).message).toBe(failures.closed);
    expect(value.confirmed).toBeUndefined();
    expect(rowDeletes(storage.calls)).toHaveLength(1);
    expect(storage.objects.has(rowKeyOf(second))).toBe(true);
  });

  for (const change of ["moved", "expired"]) {
    test(`never delete a row after the confirmed lease has ${change}`, async () => {
      const [first = ""] = cacheGrants;
      const { value, storage } = await planned((state, rows, storage) =>
        Effect.gen(function* () {
          yield* commitRetained(state, rows, cacheGrants);
          yield* markDeleting(state, rows, cacheGrants);
          expect(yield* state.ownsRemoval()).toBe(true);
          expect(yield* state.confirmRemoval()).toBe(true);
          if (change === "moved") {
            storage.put(
              leaseKey,
              JSON.stringify({
                token: "other",
                expiresAt: Date.now() + 60_000,
              })
            );
            return yield* Effect.exit(state.delete(rowRequest(first)));
          }
          // The renewal loop remains on its original clock.
          return yield* Effect.gen(function* () {
            yield* TestClock.setTime(Date.now() + 120_000);
            return yield* Effect.exit(state.delete(rowRequest(first)));
          }).pipe(Effect.provide(TestClock.layer()));
        })
      );
      expect(Exit.isFailure(value)).toBe(true);
      expect(rowDeletes(storage.calls)).toEqual([]);
      expect(storage.objects.has(rowKeyOf(first))).toBe(true);
    });
  }

  test("close when a retired row moved after confirmation", async () => {
    const [first = ""] = cacheGrants;
    const { value, storage } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        yield* commitRetained(state, rows, cacheGrants);
        yield* markDeleting(state, rows, cacheGrants);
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
});

describe("the removal checks", () => {
  test("hold only once every retained row and retired row stands as written", async () => {
    const { value } = await planned((state, rows) =>
      Effect.gen(function* () {
        const unchanged = yield* state.confirmRemoval();
        yield* commitRetained(state, rows, cacheGrants);
        yield* markDeleting(state, rows, cacheGrants.slice(0, 1));
        const partial = yield* state.confirmRemoval();
        const early = yield* Effect.exit(
          state.delete(rowRequest(cacheGrants[0] ?? ""))
        );
        return { unchanged, partial, early };
      })
    );
    expect(value.unchanged).toBe(false);
    expect(value.partial).toBe(false);
    expect(failureOf(value.early).message).toBe(failures.scope);
  });

  test("require every other row to have been read", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage);
    const unread = foundationIds[foundationIds.length - 1] ?? "";
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(
            state,
            receiptIds(all).filter((id) => id !== unread)
          );
          yield* commitRetained(state, rows, cacheGrants);
          yield* markDeleting(state, rows, cacheGrants);
          const before = yield* state.ownsRemoval();
          yield* state.get(rowRequest(unread));
          return { before, after: yield* state.ownsRemoval() };
        }),
      { generations: receipt }
    );
    expect(finished(exit)).toEqual({ before: false, after: true });
  });

  const outside: ReadonlyArray<
    [string, (storage: SyntheticStorage) => void, string]
  > = [
    [
      "a stable row changed",
      (storage) => {
        const key = rowKeyOf(foundationIds[0] ?? "");
        storage.put(key, storage.objects.get(key)?.text ?? "");
      },
      failures.changing,
    ],
    [
      "a stable row deleted",
      (storage) => {
        storage.objects.delete(rowKeyOf(foundationIds[0] ?? ""));
      },
      failures.changing,
    ],
    [
      "a retired row changed",
      (storage) => {
        const key = rowKeyOf(cacheGrants[1] ?? "");
        storage.put(key, storage.objects.get(key)?.text ?? "");
      },
      failures.changing,
    ],
    [
      "a foreign object",
      (storage) => {
        storage.put(`${prefixOf()}__stack_output__.json`, "{}");
      },
      failures.foreign,
    ],
  ];
  for (const [name, change, message] of outside) {
    test(`fail and close for ${name}`, async () => {
      const { value, storage } = await planned((state, rows, storage) =>
        Effect.gen(function* () {
          yield* commitRetained(state, rows, cacheGrants);
          yield* markDeleting(state, rows, cacheGrants);
          change(storage);
          const owned = yield* Effect.exit(state.confirmRemoval());
          const removal = yield* Effect.exit(deleteRows(state, cacheGrants));
          return { owned, removal, confirmed: state.confirmed() };
        })
      );
      expect(failureOf(value.owned).message).toBe(message);
      expect(failureOf(value.removal).message).toBeOneOf([
        failures.closed,
        failures.scope,
        message,
      ]);
      expect(value.confirmed).toBeUndefined();
      expect(rowDeletes(storage.calls)).toEqual([]);
    });
  }

  test("deny the removal after the lease moved to another deploy", async () => {
    const { value, storage } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        yield* commitRetained(state, rows, cacheGrants);
        yield* markDeleting(state, rows, cacheGrants);
        storage.put(
          leaseKey,
          JSON.stringify({ token: "other", expiresAt: Date.now() + 60_000 })
        );
        const owned = yield* state.ownsRemoval();
        const released = yield* state.confirmRemoval();
        const removal = yield* Effect.exit(
          state.delete(rowRequest(cacheGrants[0] ?? ""))
        );
        return { owned, released, removal, confirmed: state.confirmed() };
      })
    );
    expect(value.owned).toBe(false);
    expect(value.released).toBe(false);
    expect(Exit.isFailure(value.removal)).toBe(true);
    expect(value.confirmed).toBeUndefined();
    expect(rowDeletes(storage.calls)).toEqual([]);
  });

  test("deny the removal after the lease was deleted", async () => {
    const { value, storage } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        yield* commitRetained(state, rows, cacheGrants);
        yield* markDeleting(state, rows, cacheGrants);
        storage.objects.delete(leaseKey);
        return {
          owned: yield* state.ownsRemoval(),
          released: yield* state.confirmRemoval(),
        };
      })
    );
    expect(value).toEqual({ owned: false, released: false });
    expect(rowDeletes(storage.calls)).toEqual([]);
  });
});

describe("row reads", () => {
  const unexpected: ReadonlyArray<[string, (row: ResourceState) => string]> = [
    [
      "a retired row already deleting at its receipt",
      (row) => JSON.stringify(withStatus(row, "deleting")),
    ],
    [
      "a row under another FQN",
      (row) => JSON.stringify({ ...row, fqn: "PreviewEnvironmentOther" }),
    ],
    ["a row that is not JSON", () => "not json"],
  ];
  for (const [name, edit] of unexpected) {
    test(`fail and close for ${name}`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seed(storage);
      const id = cacheGrants[0] ?? "";
      const key = rowKeyOf(id);
      const stored = storage.objects.get(key);
      if (!stored) throw new Error("missing row");
      stored.text = edit(JSON.parse(stored.text));
      const exit = await run(
        storage,
        (state) =>
          Effect.gen(function* () {
            const read = yield* Effect.exit(state.get(rowRequest(id)));
            const rows = yield* planRows(
              state,
              receiptIds(all).filter((other) => other !== id)
            );
            const commit = yield* Effect.exit(
              commitRetained(state, rows, cacheGrants)
            );
            return { read, commit, confirmed: state.confirmed() };
          }),
        { generations: receipt }
      );
      const value = finished(exit);
      expect(failureOf(value.read).message).toBe(failures.malformed);
      expect(failureOf(value.commit).message).toBe(failures.closed);
      expect(value.confirmed).toBeUndefined();
      expect(
        storage.calls.filter(
          (call) =>
            call.method === "POST" &&
            call.url.searchParams.get("name") !== leaseKey
        )
      ).toEqual([]);
    });
  }

  test("fail and close when a receipt generation is stale", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage);
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const read = yield* Effect.exit(state.list(stageRequest));
          return { read, confirmed: state.confirmed() };
        }),
      {
        generations: {
          ...receipt,
          [accountApi]: String(Number(receipt[accountApi]) - 1),
        },
      }
    );
    const value = finished(exit);
    expect(failureOf(value.read).message).toBe(failures.changing);
    expect(value.confirmed).toBeUndefined();
  });
});
