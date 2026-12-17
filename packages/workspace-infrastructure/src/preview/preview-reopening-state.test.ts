import { describe, expect, test } from "bun:test";
import {
  previewClosedServiceLogicalIds as closedServiceIds,
  previewFoundationLogicalIds as foundationIds,
  previewPublishingLogicalIds as grantIds,
  previewEnvironmentResources,
  previewEnvironmentState,
  previewInitialServiceDependents,
  previewPublishingDependents,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import type {
  CreatingResourceState,
  ResourceState,
} from "alchemy/State/ResourceState";
import { type StateService, StateStoreError } from "alchemy/State/State";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import {
  previewReopeningStateFailures as failures,
  makePreviewReopeningState,
  type PreviewReopeningChecks,
  type PreviewReopeningStateOptions,
  type PreviewReopeningStep,
} from "./preview-first-create-state";
import {
  type SyntheticCall,
  type SyntheticStorage,
  syntheticStorage,
  syntheticToken,
} from "./preview-registry-state.test-utils";

const prNumber = 1878;
const sibling = 18781;
const bucket = previewEnvironmentState.bucket;
const stack = previewEnvironmentState.stack;

const frontendInvoker = "PreviewEnvironmentAccountFrontendInvoker";
const serviceApi = "PreviewEnvironmentApi";
const serviceIds = [
  serviceApi,
  "PreviewEnvironmentTasksWorker",
  "PreviewEnvironmentSchedulerWorker",
];
const apiInvoker = "PreviewEnvironmentApiInvoker";
const tasksInvoker = "PreviewEnvironmentTasksWorkerInvoker";
const schedulerInvoker = "PreviewEnvironmentSchedulerWorkerInvoker";
const frontendGrant = "PreviewEnvironmentFrontendWorkloadIdentity";
const queue = "PreviewEnvironmentQueueCacheInvalidation";
const accountApi = "PreviewEnvironmentAccountApi";
const memberType = "GCP.IAM.Member";

const closedIds = [...foundationIds, ...closedServiceIds];

interface Step {
  readonly step: PreviewReopeningStep;
  readonly starting: ReadonlyArray<string>;
  readonly created: ReadonlyArray<string>;
  readonly additions: Readonly<Record<string, ReadonlyArray<string>>>;
}

const apiStep: Step = {
  step: "api-access",
  starting: closedIds,
  created: [apiInvoker],
  additions: { [frontendInvoker]: [apiInvoker], [serviceApi]: [apiInvoker] },
};
const frontendStep: Step = {
  step: "frontend-access",
  starting: [...closedIds, apiInvoker],
  created: [frontendGrant],
  additions: {
    [frontendInvoker]: [frontendGrant],
    [apiInvoker]: [frontendGrant],
    [tasksInvoker]: [frontendGrant],
    [schedulerInvoker]: [frontendGrant],
  },
};
const publishingStep: Step = {
  step: "publishing",
  starting: [...closedIds, apiInvoker, frontendGrant],
  created: grantIds,
  additions: Object.fromEntries(
    Object.entries(previewPublishingDependents).filter(
      ([, edges]) => edges.length > 0
    )
  ),
};
const steps: ReadonlyArray<Step> = [apiStep, frontendStep, publishingStep];

const stageOf = (pr: number) =>
  previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: pr,
  }).environment_id;
const prefixOf = (pr = prNumber) => `${stack}/${stageOf(pr)}/`;
const rowKeyOf = (logicalId: string, pr = prNumber) =>
  `${prefixOf(pr)}${logicalId}.json`;
const leaseKeyOf = (pr = prNumber) => `${prefixOf(pr)}__lease__.json`;
const stageRequest = (pr = prNumber) => ({ stack, stage: stageOf(pr) });
const rowRequest = (logicalId: string, pr = prNumber) => ({
  ...stageRequest(pr),
  fqn: logicalId,
});

/** The API-closed stage's edges: no admission grant, no enqueue grant. */
const closedDownstream = (id: string): ReadonlyArray<string> => {
  const workerGrants: Readonly<Record<string, string>> = {
    PreviewEnvironmentTasksWorker: tasksInvoker,
    PreviewEnvironmentSchedulerWorker: schedulerInvoker,
  };
  if (workerGrants[id]) return [workerGrants[id]];
  return (previewInitialServiceDependents[id] ?? []).filter(
    (edge) => edge !== apiInvoker && edge !== frontendGrant
  );
};

/** Each row's edges once every step before `step` confirmed. */
const downstreamBefore = (step: Step, id: string) => [
  ...closedDownstream(id),
  ...steps
    .slice(0, steps.indexOf(step))
    .flatMap((earlier) => earlier.additions[id] ?? []),
];

const statusOf = (id: string) =>
  serviceIds.includes(id) ? "updated" : "created";

type RowStatus = "creating" | "created" | "updated";

const rowValue = (
  logicalId: string,
  status: RowStatus,
  downstream: ReadonlyArray<string> = [],
  resourceType = memberType
): ResourceState => {
  const base = {
    kind: "resource",
    resourceType,
    namespace: undefined,
    fqn: logicalId,
    logicalId,
    instanceId: "synthetic-instance",
    providerVersion: 0,
    downstream: [...downstream],
    bindings: [],
    props: { note: "reopen" },
    removalPolicy: "destroy",
    providerMode: "live",
  } satisfies Omit<CreatingResourceState, "status">;
  return status === "creating"
    ? { ...base, status }
    : { ...base, status, attr: { note: "reopen" } };
};

/** Changes one seeded row; the result is stored as its JSON text. */
type SeedEdit = (row: ResourceState) => unknown;

/** The stage as the earlier steps left it, and its receipt. */
const seed = (
  storage: SyntheticStorage,
  step: Step,
  pr = prNumber,
  edited?: readonly [string, SeedEdit]
) =>
  Object.fromEntries(
    step.starting.map((id) => {
      const row = rowValue(
        id,
        statusOf(id),
        downstreamBefore(step, id),
        serviceIds.includes(id) ? "GCP.Run.Service" : memberType
      );
      const value = edited?.[0] === id ? edited[1](row) : row;
      return [
        id,
        storage.put(rowKeyOf(id, pr), JSON.stringify(value)).generation,
      ];
    })
  );

type Store = StateService & PreviewReopeningChecks;

const runWith = <A>(
  options: PreviewReopeningStateOptions,
  body: (state: Store) => Effect.Effect<A, StateStoreError>
) =>
  makePreviewReopeningState(options).pipe(
    Effect.flatMap(body),
    Effect.scoped,
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.runPromiseExit
  );

const run = <A>(
  storage: SyntheticStorage,
  step: Step,
  body: (state: Store) => Effect.Effect<A, StateStoreError>,
  options: Partial<PreviewReopeningStateOptions> = {}
) =>
  runWith(
    {
      prNumber,
      accessToken: Redacted.make(syntheticToken),
      request: storage.request,
      generations: {},
      step: step.step,
      ...options,
    },
    body
  );

const finished = <A, E>(exit: Exit.Exit<A, E>) => {
  if (!Exit.isSuccess(exit)) throw new Error(`Expected success: ${exit}`);
  return exit.value;
};

const failureOf = <A, E>(exit: Exit.Exit<A, E>) => {
  const error = Exit.isFailure(exit)
    ? Cause.findErrorOption(exit.cause)
    : undefined;
  if (error?._tag !== "Some" || !(error.value instanceof StateStoreError)) {
    throw new Error("Expected a state store failure");
  }
  return error.value;
};

const setRow = (
  state: StateService,
  logicalId: string,
  status: RowStatus,
  pr = prNumber
) =>
  state.set({
    ...rowRequest(logicalId, pr),
    value: rowValue(logicalId, status),
  });

const setCreated = (
  state: StateService,
  step: Step,
  status: RowStatus,
  pr = prNumber
) =>
  Effect.forEach(step.created, (id) => setRow(state, id, status, pr), {
    concurrency: "unbounded",
    discard: true,
  });

/** Reads every declared row, as Alchemy's plan does. */
const planRows = (state: StateService, step: Step, pr = prNumber) =>
  Effect.forEach(
    [...step.starting, ...step.created],
    (id) => state.get(rowRequest(id, pr)),
    { concurrency: "unbounded" }
  ).pipe(
    Effect.map(
      (rows) =>
        new Map(
          rows.flatMap((row) =>
            row && row.kind !== "action" ? [[row.logicalId, row] as const] : []
          )
        )
    )
  );

/** Apply's noop commit of each parent that gains a dependent. */
const commitParents = (
  state: StateService,
  step: Step,
  rows: ReadonlyMap<string, ResourceState>,
  pr = prNumber
) =>
  Effect.forEach(
    Object.entries(step.additions),
    ([id, added]) => {
      const row = rows.get(id);
      return row
        ? state.set({
            ...rowRequest(id, pr),
            value: { ...row, downstream: [...row.downstream, ...added] },
          })
        : Effect.void;
    },
    { concurrency: "unbounded", discard: true }
  );

const deploy = (state: StateService, step: Step, pr = prNumber) =>
  Effect.gen(function* () {
    const rows = yield* planRows(state, step, pr);
    yield* setCreated(state, step, "creating", pr);
    yield* commitParents(state, step, rows, pr);
    yield* setCreated(state, step, "created", pr);
  });

const isRowUpload =
  (logicalId: string, pr = prNumber) =>
  (call: SyntheticCall) =>
    call.method === "POST" &&
    call.url.searchParams.get("name") === rowKeyOf(logicalId, pr);
const rowUploads = (calls: ReadonlyArray<SyntheticCall>) =>
  calls.filter(
    (call) =>
      call.method === "POST" &&
      !call.url.searchParams.get("name")?.endsWith("__lease__.json")
  );
const generationsOf = (storage: SyntheticStorage, step: Step, pr = prNumber) =>
  Object.fromEntries(
    [...step.starting, ...step.created].map((id) => [
      id,
      storage.objects.get(rowKeyOf(id, pr))?.generation ?? "",
    ])
  );

/** Every request stays inside one PR's stage; only its lease is deleted. */
const expectConfined = (
  calls: ReadonlyArray<SyntheticCall>,
  step: Step,
  pr = prNumber
) => {
  const objectPath = `/storage/v1/b/${bucket}/o`;
  const keys = [
    ...[...step.starting, ...step.created].map((id) => rowKeyOf(id, pr)),
    leaseKeyOf(pr),
  ];
  for (const { method, url } of calls) {
    expect(url.origin).toBe("https://storage.googleapis.com");
    if (method === "GET" && url.pathname === objectPath) {
      expect(url.searchParams.get("prefix")).toBe(prefixOf(pr));
    } else if (method === "POST") {
      expect(keys).toContain(url.searchParams.get("name") ?? "");
      expect(url.searchParams.get("ifGenerationMatch")).toMatch(
        /^(0|[1-9][0-9]*)$/
      );
    } else {
      const key = decodeURIComponent(url.pathname.slice(objectPath.length + 1));
      expect(method === "DELETE" ? [leaseKeyOf(pr)] : keys).toContain(key);
    }
  }
};

describe("the reopening steps", () => {
  test("start from the canonical stages and add only their admission parents' edges", () => {
    expect(closedIds).toHaveLength(21);
    expect(closedServiceIds).toEqual([
      ...serviceIds,
      tasksInvoker,
      schedulerInvoker,
    ]);
    expect(publishingStep.starting).toHaveLength(23);
    expect(Object.keys(previewPublishingDependents).sort()).toEqual(
      [...publishingStep.starting].sort()
    );
    expect(grantIds).toHaveLength(8);
  });

  for (const step of steps) {
    test(`${step.step} creates only its members, appends each parent once and confirms`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seed(storage, step);
      const exit = await run(
        storage,
        step,
        (state) =>
          Effect.gen(function* () {
            const unleased = yield* state.ownsReopening();
            const rows = yield* planRows(state, step);
            yield* setCreated(state, step, "creating");
            const reopening = yield* state.ownsReopening();
            const pending = yield* Effect.forEach(step.created, (id) =>
              state.ownsPending(id)
            );
            const early = state.confirmed();
            yield* commitParents(state, step, rows);
            const appended = yield* state.ownsReopening();
            yield* setCreated(state, step, "created");
            return {
              unleased,
              reopening,
              pending,
              early,
              appended,
              settled: yield* state.ownsReopening(),
              confirmed: state.confirmed(),
            };
          }),
        { generations: receipt }
      );
      const value = finished(exit);
      expect(value.unleased).toBe(false);
      expect(value.reopening).toBe(true);
      expect(value.pending.every(Boolean)).toBe(true);
      expect(value.early).toBeUndefined();
      expect(value.appended).toBe(true);
      expect(value.settled).toBe(true);
      expect(Object.isFrozen(value.confirmed)).toBe(true);
      expect(value.confirmed).toEqual(generationsOf(storage, step));
      for (const id of step.starting) {
        const added = step.additions[id] ?? [];
        expect(value.confirmed?.[id] === receipt[id]).toBe(added.length === 0);
        expect(
          storage.calls
            .filter(isRowUpload(id))
            .map((call) => call.url.searchParams.get("ifGenerationMatch"))
        ).toEqual(added.length > 0 ? [receipt[id] ?? ""] : []);
        const stored = JSON.parse(
          storage.objects.get(rowKeyOf(id))?.text ?? ""
        );
        expect(stored.status).toBe(statusOf(id));
        expect(stored.downstream).toEqual([
          ...downstreamBefore(step, id),
          ...added,
        ]);
      }
      for (const id of step.created) {
        expect(
          storage.calls
            .filter(isRowUpload(id))
            .map((call) => call.url.searchParams.get("ifGenerationMatch"))
        ).toEqual(["0", expect.stringMatching(/^[1-9][0-9]*$/)]);
      }
      expect(storage.objects.has(leaseKeyOf())).toBe(false);
      expectConfined(storage.calls, step);
    });
  }

  test("withhold confirmation until every parent recorded its member", async () => {
    for (const step of steps) {
      const storage = syntheticStorage(bucket);
      const receipt = seed(storage, step);
      const [skipped] = Object.keys(step.additions);
      const exit = await run(
        storage,
        step,
        (state) =>
          Effect.gen(function* () {
            const rows = new Map(yield* planRows(state, step));
            yield* setCreated(state, step, "creating");
            rows.delete(skipped ?? "");
            yield* commitParents(state, step, rows);
            yield* setCreated(state, step, "created");
            return state.confirmed();
          }),
        { generations: receipt }
      );
      expect(finished(exit)).toBeUndefined();
    }
  });

  test("keep a concurrent sibling PR's step in its own stage", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage, frontendStep);
    const siblingReceipt = seed(storage, frontendStep, sibling);
    const deployOf = (pr: number, generations: Record<string, string>) =>
      run(
        storage,
        frontendStep,
        (state) =>
          deploy(state, frontendStep, pr).pipe(
            Effect.map(() => state.confirmed())
          ),
        { prNumber: pr, generations }
      );
    const [own, other] = await Promise.all([
      deployOf(prNumber, receipt),
      deployOf(sibling, siblingReceipt),
    ]);
    expect(finished(own)).toEqual(generationsOf(storage, frontendStep));
    expect(finished(other)).toEqual(
      generationsOf(storage, frontendStep, sibling)
    );
    const byStage = (pr: number) =>
      storage.calls.filter((call) =>
        [
          call.url.searchParams.get("prefix"),
          call.url.searchParams.get("name"),
          decodeURIComponent(call.url.pathname),
        ].some((part) => part?.includes(prefixOf(pr)))
      );
    expect(byStage(prNumber).length + byStage(sibling).length).toBe(
      storage.calls.length
    );
    expectConfined(byStage(prNumber), frontendStep);
    expectConfined(byStage(sibling), frontendStep, sibling);
  });
});

describe("the options", () => {
  type Build = (
    valid: PreviewReopeningStateOptions
  ) => PreviewReopeningStateOptions;
  // Values the type forbids reach the store only from untyped input.
  const untyped = (json: string) => JSON.parse(json);

  const invalid: ReadonlyArray<[string, Build]> = [
    [
      "a sixth option",
      (valid) => {
        const wider = { ...valid, mode: "x" };
        return wider;
      },
    ],
    [
      "a symbol option",
      (valid) => {
        const wider = { ...valid, [Symbol("extra")]: true };
        return wider;
      },
    ],
    [
      "an inherited step",
      ({ step, ...rest }) => Object.assign(Object.create({ step }), rest),
    ],
    [
      "another option in place of an own step",
      ({ step, ...rest }) =>
        Object.assign(Object.create({ step }), { ...rest, mode: step }),
    ],
    ["an unknown step", (valid) => ({ ...valid, step: untyped('"open"') })],
    [
      "a prototype step",
      (valid) => ({ ...valid, step: untyped('"constructor"') }),
    ],
    [
      "a step of another type",
      (valid) => ({ ...valid, step: untyped('["api-access"]') }),
    ],
    ["an invalid PR", (valid) => ({ ...valid, prNumber: 0 })],
    [
      "a plain token",
      (valid) => ({
        ...valid,
        accessToken: untyped(JSON.stringify(syntheticToken)),
      }),
    ],
    [
      "the next step's receipt",
      (valid) => ({
        ...valid,
        generations: { ...valid.generations, [apiInvoker]: "5" },
      }),
    ],
    [
      "a missing service row",
      (valid) => {
        const { [serviceApi]: _, ...rest } = valid.generations;
        return { ...valid, generations: rest };
      },
    ],
    [
      "a generation 0",
      (valid) => ({
        ...valid,
        generations: { ...valid.generations, [queue]: "0" },
      }),
    ],
  ];

  for (const [name, build] of invalid) {
    test(`refuse ${name} before any request`, async () => {
      const storage = syntheticStorage(bucket);
      const valid: PreviewReopeningStateOptions = {
        prNumber,
        accessToken: Redacted.make(syntheticToken),
        request: storage.request,
        generations: seed(storage, apiStep),
        step: "api-access",
      };
      const accepted = await runWith(valid, (state) =>
        state.list(stageRequest())
      );
      expect(Exit.isSuccess(accepted)).toBe(true);
      const calls = storage.calls.length;
      const exit = await runWith(build(valid), (state) =>
        state.list(stageRequest())
      );
      expect(failureOf(exit).message).toBe(failures.scope);
      expect(storage.calls).toHaveLength(calls);
    });
  }

  test("refuse a step's receipt for another step", async () => {
    for (const [step, other] of [
      [apiStep, frontendStep],
      [frontendStep, publishingStep],
      [publishingStep, apiStep],
    ] as const) {
      const storage = syntheticStorage(bucket);
      const receipt = seed(storage, other);
      const exit = await run(
        storage,
        step,
        (state) => state.list(stageRequest()),
        { generations: receipt }
      );
      expect(failureOf(exit).message).toBe(failures.scope);
      expect(storage.calls).toHaveLength(0);
    }
  });
});

/** Runs a whole step over a stage whose `edited` row changed. */
const deployOver = async (
  step: Step,
  edited?: readonly [string, SeedEdit],
  change?: (storage: SyntheticStorage) => void
) => {
  const storage = syntheticStorage(bucket);
  const receipt = seed(storage, step, prNumber, edited);
  change?.(storage);
  const exit = await run(
    storage,
    step,
    (state) =>
      Effect.gen(function* () {
        const result = yield* Effect.exit(deploy(state, step));
        return { result, confirmed: state.confirmed() };
      }),
    { generations: receipt }
  );
  return { ...finished(exit), storage, receipt };
};

describe("the starting stage", () => {
  const malformed: ReadonlyArray<[string, Step, string, SeedEdit]> = [
    [
      "a service still created",
      apiStep,
      serviceApi,
      (row) => ({ ...row, status: "created" }),
    ],
    [
      "a worker service mid-update",
      publishingStep,
      "PreviewEnvironmentTasksWorker",
      (row) => ({ ...row, status: "updating" }),
    ],
    [
      "an account marked updated",
      apiStep,
      frontendInvoker,
      (row) => ({ ...row, status: "updated" }),
    ],
    [
      "an API grant still creating",
      frontendStep,
      apiInvoker,
      (row) => ({ ...row, status: "creating" }),
    ],
    [
      "a service keeping its old value",
      frontendStep,
      serviceApi,
      (row) => ({ ...row, old: { ...row } }),
    ],
    ["an adopting row", apiStep, queue, (row) => ({ ...row, adopting: true })],
    [
      "an adoption-blocked parent",
      apiStep,
      frontendInvoker,
      (row) => ({ ...row, adoptionBlocked: true }),
    ],
    [
      "a row with incomplete props",
      publishingStep,
      accountApi,
      (row) => ({ ...row, propsIncomplete: true }),
    ],
    [
      "a retained row",
      publishingStep,
      queue,
      (row) => ({ ...row, removalPolicy: "retain" }),
    ],
    [
      "a row without a removal policy",
      frontendStep,
      tasksInvoker,
      ({ removalPolicy: _, ...row }) => row,
    ],
    [
      "a row under another logical ID",
      apiStep,
      serviceApi,
      (row) => ({ ...row, logicalId: queue }),
    ],
  ];

  for (const [name, step, id, edit] of malformed) {
    test(`${step.step} refuses ${name} and writes no row`, async () => {
      const { result, confirmed, storage } = await deployOver(step, [id, edit]);
      expect(failureOf(result).message).toBe(failures.malformed);
      expect(confirmed).toBeUndefined();
      expect(rowUploads(storage.calls)).toHaveLength(0);
    });
  }

  const drifted: ReadonlyArray<[string, Step, (s: SyntheticStorage) => void]> =
    [
      [
        "a member row before the step",
        apiStep,
        (storage) =>
          storage.put(
            rowKeyOf(apiInvoker),
            JSON.stringify(rowValue(apiInvoker, "creating"))
          ),
      ],
      [
        "a frontend grant during API access",
        apiStep,
        (storage) =>
          storage.put(
            rowKeyOf(frontendGrant),
            JSON.stringify(rowValue(frontendGrant, "created"))
          ),
      ],
      [
        "a missing settled row",
        frontendStep,
        (storage) => storage.objects.delete(rowKeyOf(apiInvoker)),
      ],
      [
        "a settled row moved since its receipt",
        publishingStep,
        (storage) =>
          storage.put(
            rowKeyOf(queue),
            storage.objects.get(rowKeyOf(queue))?.text ?? ""
          ),
      ],
    ];

  for (const [name, step, change] of drifted) {
    test(`${step.step} refuses ${name} before any row write`, async () => {
      const { result, confirmed, storage } = await deployOver(
        step,
        undefined,
        change
      );
      expect(Exit.isFailure(result)).toBe(true);
      expect([failures.changing, failures.foreign]).toContain(
        failureOf(result).message
      );
      expect(confirmed).toBeUndefined();
      expect(rowUploads(storage.calls)).toHaveLength(0);
      if (failureOf(result).message === failures.changing) {
        expect(storage.objects.has(leaseKeyOf())).toBe(false);
      }
    });
  }
});

describe("settled parents", () => {
  /** Reads every row, creates the members, then commits one edited row. */
  /** Changes one planned row before its commit. */
  type CommitEdit = (row: ResourceState) => ResourceState;

  const commitOf = async (step: Step, id: string, edit: CommitEdit) => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage, step);
    const exit = await run(
      storage,
      step,
      (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(state, step);
          yield* setCreated(state, step, "creating");
          const row = rows.get(id);
          if (!row) return yield* Effect.die("missing row");
          const write = yield* Effect.exit(
            state.set({
              ...rowRequest(id),
              value: edit(row),
            })
          );
          const after = yield* Effect.exit(setCreated(state, step, "created"));
          return {
            write,
            after,
            owns: yield* state.ownsReopening(),
            confirmed: state.confirmed(),
          };
        }),
      { generations: receipt }
    );
    return { ...finished(exit), receipt, storage };
  };

  const appended =
    (added: ReadonlyArray<string>): CommitEdit =>
    (row) => ({ ...row, downstream: [...row.downstream, ...added] });

  const refused: ReadonlyArray<[string, Step, string, CommitEdit]> = [
    ["an edge on an unrelated row", apiStep, queue, appended([apiInvoker])],
    [
      "the API member on a worker service",
      apiStep,
      "PreviewEnvironmentTasksWorker",
      appended([apiInvoker]),
    ],
    [
      "the frontend grant on the API service",
      frontendStep,
      serviceApi,
      appended([frontendGrant]),
    ],
    [
      "an extra edge beside the declared one",
      frontendStep,
      frontendInvoker,
      appended([frontendGrant, queue]),
    ],
    [
      "a dropped edge",
      frontendStep,
      frontendInvoker,
      (row) => ({ ...row, downstream: [frontendGrant] }),
    ],
    [
      "a duplicated edge",
      apiStep,
      serviceApi,
      appended([apiInvoker, apiInvoker]),
    ],
    [
      "a service turned created",
      apiStep,
      serviceApi,
      () =>
        rowValue(
          serviceApi,
          "created",
          [...downstreamBefore(apiStep, serviceApi), apiInvoker],
          "GCP.Run.Service"
        ),
    ],
    [
      "a parent that loses its destroy policy",
      apiStep,
      frontendInvoker,
      (row) => ({ ...appended([apiInvoker])(row), removalPolicy: "retain" }),
    ],
    [
      "a parent marked with incomplete props",
      publishingStep,
      accountApi,
      (row) => ({
        ...appended(previewPublishingDependents[accountApi] ?? [])(row),
        propsIncomplete: true,
      }),
    ],
    ["an unchanged commit", apiStep, serviceApi, (row) => ({ ...row })],
    [
      "an edge on an earlier member",
      publishingStep,
      apiInvoker,
      appended([grantIds[0] ?? ""]),
    ],
  ];

  for (const [name, step, id, edit] of refused) {
    test(`${step.step} refuses ${name} and closes`, async () => {
      const { write, after, owns, confirmed, receipt, storage } =
        await commitOf(step, id, edit);
      expect(failureOf(write).message).toBe(failures.scope);
      expect(failureOf(after).message).toBe(failures.closed);
      expect(owns).toBe(false);
      expect(confirmed).toBeUndefined();
      expect(storage.objects.get(rowKeyOf(id))?.generation).toBe(receipt[id]);
      expect(storage.calls.filter(isRowUpload(id))).toHaveLength(0);
    });
  }

  test("are written once, never replayed", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage, apiStep);
    const exit = await run(
      storage,
      apiStep,
      (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(state, apiStep);
          yield* commitParents(state, apiStep, rows);
          const replay = yield* Effect.exit(
            commitParents(state, apiStep, rows)
          );
          return { replay, confirmed: state.confirmed() };
        }),
      { generations: receipt }
    );
    const value = finished(exit);
    expect(failureOf(value.replay).message).toBe(failures.scope);
    expect(value.confirmed).toBeUndefined();
    expect(
      storage.calls
        .filter(isRowUpload(serviceApi))
        .map((call) => call.url.searchParams.get("ifGenerationMatch"))
    ).toEqual([receipt[serviceApi] ?? ""]);
  });
});

describe("new members", () => {
  const writes: ReadonlyArray<
    [
      string,
      Step,
      (state: StateService) => Effect.Effect<void, StateStoreError>,
    ]
  > = [
    [
      "a member of another resource type",
      apiStep,
      (state) =>
        state.set({
          ...rowRequest(apiInvoker),
          value: rowValue(apiInvoker, "creating", [], "GCP.Run.Service"),
        }),
    ],
    [
      "a member created without a creating checkpoint",
      apiStep,
      (state) => setRow(state, apiInvoker, "created"),
    ],
    [
      "a member with dependents",
      frontendStep,
      (state) =>
        state.set({
          ...rowRequest(frontendGrant),
          value: rowValue(frontendGrant, "creating", [queue]),
        }),
    ],
    [
      "a retained member",
      apiStep,
      (state) =>
        state.set({
          ...rowRequest(apiInvoker),
          value: {
            ...rowValue(apiInvoker, "creating"),
            removalPolicy: "retain",
          },
        }),
    ],
    [
      "an adoption-blocked member",
      publishingStep,
      (state) =>
        state.set({
          ...rowRequest(grantIds[0] ?? ""),
          value: {
            ...rowValue(grantIds[0] ?? "", "creating"),
            adoptionBlocked: "migrated-fqn",
          },
        }),
    ],
    [
      "a member with incomplete props",
      frontendStep,
      (state) =>
        state.set({
          ...rowRequest(frontendGrant),
          value: {
            ...rowValue(frontendGrant, "creating"),
            propsIncomplete: true,
          },
        }),
    ],
    [
      "a member marked updated",
      apiStep,
      (state) => setRow(state, apiInvoker, "updated"),
    ],
    [
      "a created member written again",
      apiStep,
      (state) =>
        Effect.gen(function* () {
          yield* setRow(state, apiInvoker, "creating");
          yield* setRow(state, apiInvoker, "created");
          yield* setRow(state, apiInvoker, "created");
        }),
    ],
    [
      "a created member reverting to creating",
      frontendStep,
      (state) =>
        Effect.gen(function* () {
          yield* setRow(state, frontendGrant, "creating");
          yield* setRow(state, frontendGrant, "created");
          yield* setRow(state, frontendGrant, "creating");
        }),
    ],
    [
      "the next step's member",
      apiStep,
      (state) => setRow(state, frontendGrant, "creating"),
    ],
    [
      "an enqueue grant before publishing",
      frontendStep,
      (state) => setRow(state, grantIds[0] ?? "", "creating"),
    ],
    [
      "a member of the step before",
      publishingStep,
      (state) => setRow(state, apiInvoker, "creating"),
    ],
  ];

  for (const [name, step, write] of writes) {
    test(`${step.step} refuses ${name} and closes`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seed(storage, step);
      const before = new Map(
        [...storage.objects].filter(([key]) => key !== leaseKeyOf())
      );
      const exit = await run(
        storage,
        step,
        (state) =>
          Effect.gen(function* () {
            const result = yield* Effect.exit(write(state));
            const after = yield* Effect.exit(
              setRow(state, step.created[0] ?? "", "creating")
            );
            return { result, after, confirmed: state.confirmed() };
          }),
        { generations: receipt }
      );
      const value = finished(exit);
      expect(failureOf(value.result).message).toBe(failures.scope);
      expect(failureOf(value.after).message).toBe(failures.closed);
      expect(value.confirmed).toBeUndefined();
      for (const id of step.starting) {
        expect(storage.objects.get(rowKeyOf(id))).toEqual(
          before.get(rowKeyOf(id))
        );
      }
    });
  }

  test("may checkpoint creating more than once before created", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage, apiStep);
    const exit = await run(
      storage,
      apiStep,
      (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(state, apiStep);
          yield* setRow(state, apiInvoker, "creating");
          yield* setRow(state, apiInvoker, "creating");
          const owns = yield* state.ownsReopening();
          yield* commitParents(state, apiStep, rows);
          yield* setRow(state, apiInvoker, "created");
          return { owns, confirmed: state.confirmed() };
        }),
      { generations: receipt }
    );
    const value = finished(exit);
    expect(value.owns).toBe(true);
    expect(value.confirmed).toEqual(generationsOf(storage, apiStep));
  });
});

describe("ownership", () => {
  test("ends once another deploy takes the lease", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage, apiStep);
    const exit = await run(
      storage,
      apiStep,
      (state) =>
        Effect.gen(function* () {
          yield* setRow(state, apiInvoker, "creating");
          const before = yield* state.ownsReopening();
          storage.put(
            leaseKeyOf(),
            JSON.stringify({
              token: "another-deploy",
              expiresAt: Date.now() + 60_000,
            })
          );
          return {
            before,
            after: yield* state.ownsReopening(),
            pending: yield* state.ownsPending(apiInvoker),
          };
        }),
      { generations: receipt }
    );
    expect(finished(exit)).toEqual({
      before: true,
      after: false,
      pending: false,
    });
  });

  test("ends once the lease expired", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage, frontendStep);
    const exit = await run(
      storage,
      frontendStep,
      (state) =>
        Effect.gen(function* () {
          yield* setRow(state, frontendGrant, "creating");
          const before = yield* state.ownsReopening();
          const after = yield* Effect.gen(function* () {
            yield* TestClock.setTime(Date.now() + 120_000);
            return yield* state.ownsReopening();
          }).pipe(Effect.provide(TestClock.layer()));
          return { before, after };
        }),
      { generations: receipt }
    );
    expect(finished(exit)).toEqual({ before: true, after: false });
  });

  const changes: ReadonlyArray<[string, (storage: SyntheticStorage) => void]> =
    [
      [
        "a settled row rewritten in place",
        (storage) =>
          storage.put(
            rowKeyOf(serviceApi),
            storage.objects.get(rowKeyOf(serviceApi))?.text ?? ""
          ),
      ],
      [
        "an unrelated row rewritten in place",
        (storage) =>
          storage.put(
            rowKeyOf(queue),
            storage.objects.get(rowKeyOf(queue))?.text ?? ""
          ),
      ],
      [
        "a member rewritten by another writer",
        (storage) =>
          storage.put(
            rowKeyOf(apiInvoker),
            JSON.stringify(rowValue(apiInvoker, "creating"))
          ),
      ],
      [
        "an extra stage key",
        (storage) => storage.put(`${prefixOf()}PreviewExtra.json`, "{}"),
      ],
      [
        "a deleted settled row",
        (storage) => storage.objects.delete(rowKeyOf(frontendInvoker)),
      ],
    ];

  for (const [name, change] of changes) {
    test(`ends with ${name} and closes`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seed(storage, apiStep);
      const exit = await run(
        storage,
        apiStep,
        (state) =>
          Effect.gen(function* () {
            yield* setRow(state, apiInvoker, "creating");
            const before = yield* state.ownsReopening();
            change(storage);
            const after = yield* Effect.exit(state.ownsReopening());
            return { before, after, confirmed: state.confirmed() };
          }),
        { generations: receipt }
      );
      const value = finished(exit);
      expect(value.before).toBe(true);
      expect(
        Exit.isSuccess(value.after)
          ? value.after.value
          : failureOf(value.after).message
      ).not.toBe(true);
      expect(value.confirmed).toBeUndefined();
    });
  }

  test("closes after a parent's append loses its precondition", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage, apiStep);
    storage.intercept((call) => {
      if (isRowUpload(serviceApi)(call)) {
        storage.put(
          rowKeyOf(serviceApi),
          storage.objects.get(rowKeyOf(serviceApi))?.text ?? ""
        );
      }
      return undefined;
    });
    const exit = await run(
      storage,
      apiStep,
      (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(state, apiStep);
          yield* setRow(state, apiInvoker, "creating");
          const write = yield* Effect.exit(commitParents(state, apiStep, rows));
          return {
            write,
            owns: yield* state.ownsReopening(),
            confirmed: state.confirmed(),
          };
        }),
      { generations: receipt }
    );
    const value = finished(exit);
    expect(failureOf(value.write).message).toBe(failures.conflict);
    expect(value.owns).toBe(false);
    expect(value.confirmed).toBeUndefined();
  });

  test("owns no settled or foreign row as pending", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage, frontendStep);
    for (const id of [serviceApi, apiInvoker, queue, grantIds[0] ?? ""]) {
      const exit = await run(
        storage,
        frontendStep,
        (state) => state.ownsPending(id),
        { generations: receipt }
      );
      expect(failureOf(exit).message).toBe(failures.scope);
    }
    expect(storage.calls).toHaveLength(0);
  });
});

describe("the store", () => {
  const refused: ReadonlyArray<
    [string, (state: StateService) => Effect.Effect<unknown, StateStoreError>]
  > = [
    ["settled row deletes", (state) => state.delete(rowRequest(serviceApi))],
    ["member row deletes", (state) => state.delete(rowRequest(apiInvoker))],
    ["stage deletes", (state) => state.deleteStack(stageRequest())],
    ["stack outputs", (state) => state.getOutput(stageRequest())],
    [
      "stack output writes",
      (state) => state.setOutput({ ...stageRequest(), value: {} }),
    ],
    ["stage listings", (state) => state.listStages(stack)],
    [
      "a sibling PR's row",
      (state) => state.get(rowRequest(serviceApi, sibling)),
    ],
  ];

  for (const [name, operation] of refused) {
    test(`refuses ${name}`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seed(storage, apiStep);
      seed(storage, apiStep, sibling);
      const before = new Map(storage.objects);
      const exit = await run(storage, apiStep, operation, {
        generations: receipt,
      });
      expect(failureOf(exit).message).toBe(failures.scope);
      expect(new Map(storage.objects)).toEqual(before);
      expect(rowUploads(storage.calls)).toHaveLength(0);
      expectConfined(storage.calls, apiStep);
    });
  }
});
