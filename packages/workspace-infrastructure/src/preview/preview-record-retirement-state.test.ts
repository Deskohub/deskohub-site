import { describe, expect, test } from "bun:test";
import {
  previewRecordPlan,
  previewRecordRemoval,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type { ResourceState } from "alchemy/State/ResourceState";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import type { PreviewDeploymentRecord } from "./preview-deployment-secret";
import {
  incomingDeploymentId,
  syntheticDeploymentId,
} from "./preview-deployment-secret.test-utils";
import {
  previewGrantRetirementStateFailures as failures,
  interruptedMarkers,
} from "./preview-grant-retirement-state";
import type {
  PreviewRecordRemovalStep,
  PreviewRecordRetirementStateOptions,
} from "./preview-record-retirement-state";
import {
  applyRecordStep,
  bucket,
  dropRecordEdges,
  edgesDropped,
  expectRecordConfined,
  markRecordDeleting,
  plannedRecords,
  planRecords,
  prNumber,
  type RecordStore,
  recordKeyOf,
  recordLeaseKey,
  recordPrefixOf,
  recordRowRequest,
  recordStageRequest,
  recordUploads,
  runRecords,
  seedRecords,
} from "./preview-record-retirement-state.test-utils";
import { syntheticStorage } from "./preview-registry-state.test-utils";
import {
  failureOf,
  finished,
  prefixOf,
  type Rows,
  rowDeletes,
  rowOf,
  untyped,
} from "./preview-retirement-state.test-utils";

type Phase = PreviewDeploymentRecord["phase"];
const oldest = (phase: Phase): PreviewDeploymentRecord => ({
  deploymentId: syntheticDeploymentId,
  phase,
});
const newest = (phase: Phase): PreviewDeploymentRecord => ({
  deploymentId: incomingDeploymentId,
  phase,
});

const steps: ReadonlyArray<
  readonly [PreviewRecordRemovalStep, ReadonlyArray<PreviewDeploymentRecord>]
> = [
  ["frontend", [oldest("frontend")]],
  ["services", [oldest("services")]],
  ["services", [oldest("services"), newest("services")]],
  ["services", [oldest("services"), newest("frontend")]],
  ["container", [oldest("empty")]],
  ["container", [oldest("empty"), newest("services")]],
  ["container", [oldest("empty"), newest("frontend")]],
];

const label = (deployments: ReadonlyArray<PreviewDeploymentRecord>) =>
  deployments.map(({ phase }) => phase).join(" + ");

/** After any refusal: nothing more is written, deleted or confirmed. */
const closedAfter = (state: RecordStore, rows: Rows, id: string) =>
  Effect.gen(function* () {
    const write = yield* Effect.exit(markRecordDeleting(state, rows, id));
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

const rowUploadNames = (storage: ReturnType<typeof syntheticStorage>) =>
  storage.calls
    .filter(
      (call) =>
        call.method === "POST" &&
        call.url.searchParams.get("name") !== recordLeaseKey
    )
    .map((call) => call.url.searchParams.get("name") ?? "");

describe("retiring one step of the oldest record", () => {
  for (const [remove, deployments] of steps) {
    const { before, after, retired } = previewRecordRemoval(
      prNumber,
      deployments,
      remove
    );
    const removals = edgesDropped(deployments, remove);
    test(`${remove} from ${label(deployments)} retires ${retired.length} row(s)`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seedRecords(storage, deployments);
      const ids = before.logicalIds;
      expect(Object.keys(receipt)).toEqual([...ids]);
      const exit = await runRecords(
        storage,
        (state) =>
          Effect.gen(function* () {
            const listed = yield* state.list(recordStageRequest);
            const rows = yield* planRecords(state, ids);
            const beforeChanges = yield* state.ownsRemoval();
            yield* applyRecordStep(state, rows, deployments, remove);
            const owned = yield* state.ownsRemoval();
            const early = state.confirmed();
            const released = yield* state.confirmRemoval();
            const marked = retired.map(
              (id) => storage.objects.get(recordKeyOf(id))?.generation
            );
            const partial: Array<unknown> = [];
            for (const id of retired) {
              partial.push(state.confirmed());
              yield* state.delete(recordRowRequest(id));
            }
            const settled = yield* state.ownsRemoval();
            const relisted = yield* state.list(recordStageRequest);
            yield* planRecords(state, relisted);
            return {
              listed,
              beforeChanges,
              owned,
              early,
              released,
              marked,
              partial,
              settled,
              relisted,
              confirmed: state.confirmed(),
            };
          }),
        { generations: receipt, deployments, remove }
      );
      const value = finished(exit);
      expect([...value.listed].sort()).toEqual([...ids].sort());
      expect(value.beforeChanges).toBe(false);
      expect(value.owned).toBe(true);
      expect(value.early).toBeUndefined();
      expect(value.released).toBe(true);
      expect(value.partial).toEqual(retired.map(() => undefined));
      expect(value.settled).toBe(false);
      expect([...value.relisted].sort()).toEqual([...after.logicalIds].sort());
      expect(Object.isFrozen(value.confirmed)).toBe(true);
      expect(value.confirmed).toEqual(
        Object.fromEntries(
          after.logicalIds.map((id) => [
            id,
            storage.objects.get(recordKeyOf(id))?.generation ?? "",
          ])
        )
      );
      // A newer record's rows stand at their exact prior generations.
      const replacement = after.records.find(
        ({ deploymentId }) => deploymentId === incomingDeploymentId
      );
      for (const id of Object.keys(replacement?.dependents ?? {})) {
        expect(value.confirmed?.[id]).toBe(receipt[id]);
        expect(recordUploads(storage.calls, id)).toEqual([]);
      }
      // Each retained row is written once, without exactly the retired edges.
      const afterEdges = new Map(
        after.records.flatMap(({ dependents }) => Object.entries(dependents))
      );
      for (const id of after.logicalIds) {
        const object = storage.objects.get(recordKeyOf(id));
        expect(JSON.parse(object?.text ?? "{}").downstream).toEqual(
          afterEdges.get(id)
        );
        expect(recordUploads(storage.calls, id)).toEqual(
          removals.has(id) ? [receipt[id] ?? ""] : []
        );
        if (!removals.has(id)) expect(object?.generation).toBe(receipt[id]);
      }
      for (const id of retired) {
        expect(recordUploads(storage.calls, id)).toEqual([receipt[id] ?? ""]);
        expect(storage.objects.has(recordKeyOf(id))).toBe(false);
      }
      // Every parent commit lands before the first marker.
      expect(rowUploadNames(storage)).toEqual([
        ...[...removals.keys()].map((id) => recordKeyOf(id)),
        ...retired.map((id) => recordKeyOf(id)),
      ]);
      expect(
        rowDeletes(storage.calls).map((call) =>
          call.url.searchParams.get("ifGenerationMatch")
        )
      ).toEqual(value.marked.map((generation) => generation ?? ""));
      expect(storage.objects.has(recordLeaseKey)).toBe(false);
      expectRecordConfined(storage.calls, ids);
    });
  }

  test("drops exactly the edges the plan retires", () => {
    const ids = (deployments: ReadonlyArray<PreviewDeploymentRecord>) =>
      previewRecordPlan(prNumber, deployments).records[0]?.identity.logicalIds;
    const frontend = ids([oldest("frontend")]);
    expect(edgesDropped([oldest("frontend")], "frontend")).toEqual(
      new Map([
        [frontend?.secret ?? "", [frontend?.frontend ?? ""]],
        [frontend?.api ?? "", [frontend?.frontend ?? ""]],
        [frontend?.worker ?? "", [frontend?.frontend ?? ""]],
      ])
    );
    expect(
      edgesDropped([oldest("services"), newest("frontend")], "services")
    ).toEqual(
      new Map([
        [frontend?.secret ?? "", [frontend?.api ?? "", frontend?.worker ?? ""]],
      ])
    );
    expect(
      edgesDropped([oldest("empty"), newest("frontend")], "container")
    ).toEqual(new Map());
  });

  test("leaves the environment stage and another PR's record stage untouched", async () => {
    const storage = syntheticStorage(bucket);
    const deployments = [oldest("services"), newest("frontend")];
    seedRecords(storage, deployments, { pr: 1879 });
    storage.put(`${prefixOf()}PreviewEnvironmentApi.json`, "{}");
    const untouched = [...storage.objects];
    const { value } = await plannedRecords(
      deployments,
      "services",
      (state, rows) =>
        Effect.gen(function* () {
          yield* applyRecordStep(state, rows, deployments, "services");
          yield* state.confirmRemoval();
          const { retired } = previewRecordRemoval(
            prNumber,
            deployments,
            "services"
          );
          for (const id of retired) yield* state.delete(recordRowRequest(id));
          return state.confirmed();
        }),
      { storage }
    );
    expect(value).toBeDefined();
    for (const [key, object] of untouched) {
      expect(storage.objects.get(key)).toEqual(object);
    }
    expectRecordConfined(
      storage.calls,
      previewRecordPlan(prNumber, deployments).logicalIds
    );
  });
});

describe("before any request", () => {
  const deployments = [oldest("services"), newest("frontend")];
  const plan = previewRecordPlan(prNumber, deployments);
  const refused: ReadonlyArray<
    [
      string,
      (
        receipt: Record<string, string>
      ) => Partial<PreviewRecordRetirementStateOptions>,
    ]
  > = [
    ["a PR number that is not positive", () => ({ prNumber: 0 })],
    [
      "a plain token",
      () => ({ accessToken: untyped(JSON.stringify("synthetic")) }),
    ],
    ["a token with a space", () => ({ accessToken: Redacted.make("a b") })],
    ["no transport", () => ({ request: untyped("null") })],
    ["another option", () => untyped('{"stepId":"x"}')],
    ["an unknown step", () => ({ remove: untyped('"secret"') })],
    ["a step the oldest record cannot take", () => ({ remove: "container" })],
    ["a step aimed at the newest record", () => ({ remove: "frontend" })],
    [
      "an empty replacement",
      () => ({ deployments: [oldest("services"), newest("empty")] }),
    ],
    ["no deployments", () => ({ deployments: untyped("null") })],
    [
      "a malformed deployment",
      () => ({
        deployments: untyped(
          JSON.stringify([{ ...oldest("services"), extra: 1 }])
        ),
      }),
    ],
    [
      "a missing generation",
      (receipt) => {
        const [first = ""] = plan.logicalIds;
        const { [first]: _, ...rest } = receipt;
        return { generations: rest };
      },
    ],
    [
      "an extra generation",
      (receipt) => ({
        generations: { ...receipt, PreviewEnvironmentApi: "1" },
      }),
    ],
    [
      "a padded generation",
      (receipt) => ({
        generations: Object.fromEntries(
          Object.entries(receipt).map(([id, generation]) => [
            id,
            `0${generation}`,
          ])
        ),
      }),
    ],
    [
      "generations of the plan after the step",
      () => ({
        generations: Object.fromEntries(
          previewRecordRemoval(
            prNumber,
            deployments,
            "services"
          ).after.logicalIds.map((id) => [id, "1"])
        ),
      }),
    ],
  ];
  for (const [name, options] of refused) {
    test(`refuse ${name}`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seedRecords(storage, deployments);
      const exit = await runRecords(storage, () => Effect.void, {
        generations: receipt,
        deployments,
        remove: "services",
        ...options(receipt),
      });
      expect(failureOf(exit).message).toBe(failures.scope);
      expect(storage.calls).toEqual([]);
    });
  }
});

describe("row writes", () => {
  const deployments = [oldest("services"), newest("frontend")];
  const { before } = previewRecordRemoval(prNumber, deployments, "services");
  const [outgoing, incoming] = before.records;
  const ids = outgoing?.identity.logicalIds;
  const replacement = incoming?.identity.logicalIds;
  const secret = ids?.secret ?? "";
  const readers = [ids?.api ?? "", ids?.worker ?? ""];

  const commitSecret = (state: RecordStore, rows: Rows) =>
    dropRecordEdges(state, rows, secret, readers);

  const wrongWrites: ReadonlyArray<
    [
      string,
      (state: RecordStore, rows: Rows) => Effect.Effect<unknown, unknown>,
    ]
  > = [
    [
      "a commit that drops only one retired edge",
      (state, rows) => dropRecordEdges(state, rows, secret, [readers[0] ?? ""]),
    ],
    [
      "a commit that adds an edge",
      (state, rows) =>
        state.set({
          ...recordRowRequest(secret),
          value: {
            ...rowOf(rows, secret),
            downstream: [replacement?.secret ?? ""],
          },
        }),
    ],
    [
      "a commit that changes another field",
      (state, rows) =>
        state.set({
          ...recordRowRequest(secret),
          value: {
            ...rowOf(rows, secret),
            downstream: [],
            props: { note: "other" },
          },
        }),
    ],
    [
      "an edge dropped from the replacement",
      (state, rows) =>
        dropRecordEdges(state, rows, replacement?.secret ?? "", [
          replacement?.frontend ?? "",
        ]),
    ],
    [
      "a replacement row marked deleting",
      (state, rows) =>
        markRecordDeleting(state, rows, replacement?.frontend ?? ""),
    ],
    [
      "the retained secret marked deleting",
      (state, rows) => markRecordDeleting(state, rows, secret),
    ],
    [
      "a retired reader marked before its parent's commit",
      (state, rows) => markRecordDeleting(state, rows, readers[0] ?? ""),
    ],
  ];
  for (const [name, write] of wrongWrites) {
    test(`refuse ${name} and close`, async () => {
      const { value, storage, receipt } = await plannedRecords(
        deployments,
        "services",
        (state, rows) =>
          Effect.gen(function* () {
            const refused = yield* Effect.exit(write(state, rows));
            return { refused, after: yield* closedAfter(state, rows, secret) };
          })
      );
      expect(failureOf(value.refused).message).toBe(failures.scope);
      expectClosed(value.after);
      for (const id of before.logicalIds) {
        expect(storage.objects.get(recordKeyOf(id))?.generation).toBe(
          receipt[id]
        );
      }
    });
  }

  test("refuse a second commit of the retained row and close", async () => {
    const { value } = await plannedRecords(
      deployments,
      "services",
      (state, rows) =>
        Effect.gen(function* () {
          yield* commitSecret(state, rows);
          const again = yield* Effect.exit(commitSecret(state, rows));
          return {
            again,
            after: yield* closedAfter(state, rows, readers[0] ?? ""),
          };
        })
    );
    expect(failureOf(value.again).message).toBe(failures.scope);
    expectClosed(value.after);
  });

  test("close on an upload without a clear answer and never retry it", async () => {
    const { value, storage } = await plannedRecords(
      deployments,
      "services",
      (state, rows, storage) =>
        Effect.gen(function* () {
          storage.intercept((call) =>
            call.method === "POST" &&
            call.url.searchParams.get("name") !== recordLeaseKey
              ? new Response("unavailable", { status: 503 })
              : undefined
          );
          const commit = yield* Effect.exit(commitSecret(state, rows));
          storage.intercept(undefined);
          const replay = yield* Effect.exit(commitSecret(state, rows));
          return {
            commit,
            replay,
            after: yield* closedAfter(state, rows, secret),
          };
        })
    );
    expect(failureOf(value.commit).message).toBe(failures.unwritable);
    expect(failureOf(value.replay).message).toBe(failures.closed);
    expect(recordUploads(storage.calls, secret)).toHaveLength(1);
    expectClosed(value.after);
  });

  const unfit: ReadonlyArray<
    readonly [string, (row: ResourceState) => ResourceState]
  > = [
    ["a binding", (row) => ({ ...row, bindings: [untyped('{"sid":"x"}')] })],
    [
      "the retain removal policy",
      (row) => ({ ...row, removalPolicy: "retain" }),
    ],
    ...interruptedMarkers.map(
      (marker) =>
        [
          `the ${marker} marker`,
          (row: ResourceState) =>
            untyped<ResourceState>(JSON.stringify({ ...row, [marker]: true })),
        ] as const
    ),
  ];
  for (const [name, change] of unfit) {
    test(`refuse to mark a retired row with ${name}`, async () => {
      const container = [oldest("empty"), newest("services")];
      const target = previewRecordRemoval(prNumber, container, "container")
        .retired[0];
      const { value, storage, receipt } = await plannedRecords(
        container,
        "container",
        (state, rows) =>
          Effect.gen(function* () {
            const mark = yield* Effect.exit(
              markRecordDeleting(state, rows, target ?? "")
            );
            return {
              mark,
              after: yield* closedAfter(state, rows, target ?? ""),
            };
          }),
        { rowAt: (row) => (row.logicalId === target ? change(row) : row) }
      );
      expect(failureOf(value.mark).message).toBe(failures.scope);
      expectClosed(value.after);
      expect(storage.objects.get(recordKeyOf(target ?? ""))?.generation).toBe(
        receipt[target ?? ""]
      );
    });
  }
});

describe("the stage and its lease", () => {
  const deployments = [oldest("empty"), newest("frontend")];
  const { retired } = previewRecordRemoval(prNumber, deployments, "container");
  const [secret = ""] = retired;

  test("fail and close for a foreign row in the record stage", async () => {
    const { value, storage } = await plannedRecords(
      deployments,
      "container",
      (state, rows, storage) =>
        Effect.gen(function* () {
          yield* markRecordDeleting(state, rows, secret);
          storage.put(`${recordPrefixOf()}PreviewRecordForeign.json`, "{}");
          const owned = yield* Effect.exit(state.confirmRemoval());
          const removal = yield* Effect.exit(
            state.delete(recordRowRequest(secret))
          );
          return { owned, removal, confirmed: state.confirmed() };
        })
    );
    expect(failureOf(value.owned).message).toBe(failures.foreign);
    expect(Exit.isFailure(value.removal)).toBe(true);
    expect(value.confirmed).toBeUndefined();
    expect(rowDeletes(storage.calls)).toEqual([]);
  });

  test("fail and close when a receipt generation is stale", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedRecords(storage, deployments);
    const moved = Object.keys(receipt).at(-1) ?? "";
    storage.put(
      recordKeyOf(moved),
      storage.objects.get(recordKeyOf(moved))?.text ?? ""
    );
    const exit = await runRecords(
      storage,
      (state) => planRecords(state, Object.keys(receipt)),
      { generations: receipt, deployments, remove: "container" }
    );
    expect(failureOf(exit).message).toBe(failures.changing);
    expect(rowDeletes(storage.calls)).toEqual([]);
  });

  test("deny the removal after the lease moved to another deploy", async () => {
    const { value, storage } = await plannedRecords(
      deployments,
      "container",
      (state, rows, storage) =>
        Effect.gen(function* () {
          yield* markRecordDeleting(state, rows, secret);
          storage.put(
            recordLeaseKey,
            JSON.stringify({ token: "other", expiresAt: Date.now() + 60_000 })
          );
          const owned = yield* state.ownsRemoval();
          const released = yield* state.confirmRemoval();
          const removal = yield* Effect.exit(
            state.delete(recordRowRequest(secret))
          );
          return { owned, released, removal, confirmed: state.confirmed() };
        })
    );
    expect(value.owned).toBe(false);
    expect(value.released).toBe(false);
    expect(Exit.isFailure(value.removal)).toBe(true);
    expect(value.confirmed).toBeUndefined();
    expect(rowDeletes(storage.calls)).toEqual([]);
    expect(storage.objects.has(recordKeyOf(secret))).toBe(true);
  });

  for (const change of ["moved", "expired"]) {
    test(`never delete a row after the confirmed lease has ${change}`, async () => {
      const { value, storage } = await plannedRecords(
        deployments,
        "container",
        (state, rows, storage) =>
          Effect.gen(function* () {
            yield* markRecordDeleting(state, rows, secret);
            expect(yield* state.confirmRemoval()).toBe(true);
            if (change === "moved") {
              storage.put(
                recordLeaseKey,
                JSON.stringify({
                  token: "other",
                  expiresAt: Date.now() + 60_000,
                })
              );
              return yield* Effect.exit(state.delete(recordRowRequest(secret)));
            }
            return yield* Effect.gen(function* () {
              yield* TestClock.setTime(Date.now() + 120_000);
              return yield* Effect.exit(state.delete(recordRowRequest(secret)));
            }).pipe(Effect.provide(TestClock.layer()));
          })
      );
      expect(Exit.isFailure(value)).toBe(true);
      expect(rowDeletes(storage.calls)).toEqual([]);
      expect(storage.objects.has(recordKeyOf(secret))).toBe(true);
    });
  }

  test("refuse a delete of a surviving row and a stage-wide delete", async () => {
    const survivor = previewRecordPlan(prNumber, deployments).logicalIds.at(-1);
    const { value, storage } = await plannedRecords(
      deployments,
      "container",
      (state, rows) =>
        Effect.gen(function* () {
          yield* markRecordDeleting(state, rows, secret);
          yield* state.confirmRemoval();
          const removal = yield* Effect.exit(
            state.delete(recordRowRequest(survivor ?? ""))
          );
          const stage = yield* Effect.exit(
            state.deleteStack(recordStageRequest)
          );
          return { removal, stage, confirmed: state.confirmed() };
        })
    );
    expect(failureOf(value.removal).message).toBe(failures.scope);
    expect(Exit.isFailure(value.stage)).toBe(true);
    expect(value.confirmed).toBeUndefined();
    expect(rowDeletes(storage.calls)).toEqual([]);
  });

  test("refuse a delete before the removal is confirmed", async () => {
    const { value, storage } = await plannedRecords(
      deployments,
      "container",
      (state, rows) =>
        Effect.gen(function* () {
          yield* markRecordDeleting(state, rows, secret);
          const owned = yield* state.ownsRemoval();
          const early = yield* Effect.exit(
            state.delete(recordRowRequest(secret))
          );
          return { owned, early, confirmed: state.confirmed() };
        })
    );
    expect(value.owned).toBe(true);
    expect(failureOf(value.early).message).toBe(failures.scope);
    expect(value.confirmed).toBeUndefined();
    expect(rowDeletes(storage.calls)).toEqual([]);
  });
});
