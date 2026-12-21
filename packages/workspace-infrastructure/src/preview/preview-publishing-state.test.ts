import { describe, expect, test } from "bun:test";
import {
  previewFoundationLogicalIds as foundationIds,
  previewPublishingLogicalIds as grantIds,
  previewEnvironmentResources,
  previewEnvironmentState,
  previewPublishingDependents,
  previewRegistryLogicalId,
  previewRegistryStack,
  previewInitialServiceLogicalIds as serviceIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Alchemy from "alchemy";
import { resolveUpstream, upstreamAny } from "alchemy/Output";
import { Stack, type StackSpec } from "alchemy/Stack";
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
import { unboundProviders } from "../stack-registration";
import { resolve, serviceOutputsFor } from "./preview-environment.test-utils";
import type { PreviewQueueMode } from "./preview-environment-queues";
import { declarePreviewEnvironmentServices } from "./preview-environment-services";
import type {
  FirstCreateChecks,
  SettledFirstCreateStateOptions,
} from "./preview-first-create-state";
import { initialServiceBindings } from "./preview-initial-services.test-utils";
import {
  previewPublishingStateFailures as failures,
  makePreviewPublishingState,
} from "./preview-publishing-state";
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
const settledIds = [...foundationIds, ...serviceIds];
const allIds = [...settledIds, ...grantIds];

const queue = "PreviewEnvironmentQueueCacheInvalidation";
const holdQueue = "PreviewEnvironmentQueueReservationHoldCleanup";
const accountApi = "PreviewEnvironmentAccountApi";
const accountWorker = "PreviewEnvironmentAccountWorker";
const serviceApi = "PreviewEnvironmentApi";
const grantApi = `${queue}EnqueuerApi`;
const grantWorker = `${queue}EnqueuerWorker`;

const stageOf = (pr: number) =>
  previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: pr,
  }).environment_id;
const prefixOf = (pr = prNumber) => `${stack}/${stageOf(pr)}/`;
const rowKeyOf = (logicalId: string, pr = prNumber) =>
  `${prefixOf(pr)}${logicalId}.json`;
const leaseKeyOf = (pr = prNumber) => `${prefixOf(pr)}__lease__.json`;
const leaseKey = leaseKeyOf();
const stageRequest = (pr = prNumber) => ({ stack, stage: stageOf(pr) });
const rowRequest = (logicalId: string, pr = prNumber) => ({
  ...stageRequest(pr),
  fqn: logicalId,
});

/**
 * Registers the services declaration in one queue mode, with the real
 * beta.87 constructors, and derives each row's downstream from both prop
 * and binding edges, as Alchemy's plan does.
 */
const register = async (mode: PreviewQueueMode) => {
  const resources: StackSpec["resources"] = {};
  const bindings: StackSpec["bindings"] = {};
  const actions: StackSpec["actions"] = {};
  const spec = {
    name: stack,
    stage: stageOf(prNumber),
    resources,
    bindings,
    actions,
  };
  const exit = await declarePreviewEnvironmentServices(
    initialServiceBindings(prNumber),
    mode
  ).pipe(
    Effect.provideService(Alchemy.Stage, spec.stage),
    Effect.provide(unboundProviders),
    Effect.provideService(Stack, spec),
    Effect.runPromiseExit
  );
  if (!Exit.isSuccess(exit)) throw new Error(`Declaration failed: ${exit}`);
  const upstream = new Map(
    Object.entries(resources).map(([id, entry]) => [
      id,
      [
        ...new Set([
          ...Object.keys(resolveUpstream(entry.Props)),
          ...Object.values(upstreamAny(spec.bindings[id] ?? [])).map(
            (resource) => resource.FQN
          ),
        ]),
      ].filter((up) => up !== id),
    ])
  );
  const downstream = new Map<string, Array<string>>(
    Object.keys(resources).map((id) => [id, []])
  );
  for (const [id, ups] of upstream) {
    for (const up of ups) downstream.get(up)?.push(id);
  }
  return { resources, bindings: spec.bindings, upstream, downstream };
};

const draining = await register("draining");
const publishing = await register("publishing");
/** The edges each row gains when the queues start publishing. */
const addedEdges = (id: string) =>
  (publishing.downstream.get(id) ?? []).filter(
    (edge) => !(draining.downstream.get(id) ?? []).includes(edge)
  );

const rowValue = (
  logicalId: string,
  status: "creating" | "created",
  downstream: ReadonlyArray<string> = []
): ResourceState => {
  const base: Omit<CreatingResourceState, "status"> = {
    kind: "resource",
    resourceType: "Synthetic.Preview",
    namespace: undefined,
    fqn: logicalId,
    logicalId,
    instanceId: "synthetic-instance",
    providerVersion: 0,
    downstream: [...downstream],
    bindings: [],
    props: { note: "first" },
    removalPolicy: "destroy",
    providerMode: "live",
  };
  return status === "creating"
    ? { ...base, status }
    : { ...base, status, attr: { note: "first" } };
};

/** The stage as the foundation and initial service deploys left it. */
const seedSettled = (storage: SyntheticStorage, pr = prNumber) =>
  Object.fromEntries(
    settledIds.map((id) => [
      id,
      storage.put(
        rowKeyOf(id, pr),
        JSON.stringify(
          rowValue(id, "created", draining.downstream.get(id) ?? [])
        )
      ).generation,
    ])
  );

type Store = StateService & FirstCreateChecks;

const setGrant = (
  state: StateService,
  logicalId: string,
  status: "creating" | "created",
  pr = prNumber
) =>
  state.set({
    ...rowRequest(logicalId, pr),
    value: rowValue(logicalId, status),
  });

const setGrants = (
  state: StateService,
  status: "creating" | "created",
  pr = prNumber
) =>
  Effect.forEach(grantIds, (id) => setGrant(state, id, status, pr), {
    concurrency: "unbounded",
    discard: true,
  });

/** Reads every declared row, as Alchemy's plan does. */
const planRows = (state: StateService, pr = prNumber) =>
  Effect.forEach(allIds, (id) => state.get(rowRequest(id, pr)), {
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

/** Apply's noop commit: the persisted row with the plan's downstream. */
const noopCommit = (
  state: StateService,
  row: ResourceState,
  downstream: ReadonlyArray<string>,
  pr = prNumber
) =>
  state.set({
    ...rowRequest(row.logicalId, pr),
    value: { ...row, downstream: [...downstream] },
  });

/** Commits each settled row whose declared downstream changed. */
const commitDownstream = (
  state: StateService,
  rows: ReadonlyMap<string, ResourceState>,
  pr = prNumber
) =>
  Effect.forEach(
    settledIds,
    (id) => {
      const row = rows.get(id);
      const next = publishing.downstream.get(id) ?? [];
      return row &&
        (row.downstream.length !== next.length ||
          !next.every((edge) => row.downstream.includes(edge)))
        ? noopCommit(state, row, next, pr)
        : Effect.void;
    },
    { concurrency: "unbounded", discard: true }
  );

/** The whole publishing deploy of one PR's stage. */
const deploy = (state: StateService, pr = prNumber) =>
  Effect.gen(function* () {
    const rows = yield* planRows(state, pr);
    yield* setGrants(state, "creating", pr);
    yield* commitDownstream(state, rows, pr);
    yield* setGrants(state, "created", pr);
  });

const storeFor = (
  storage: SyntheticStorage,
  options: Partial<SettledFirstCreateStateOptions>
) =>
  makePreviewPublishingState({
    prNumber,
    accessToken: Redacted.make(syntheticToken),
    request: storage.request,
    generations: {},
    ...options,
  });

const run = <A>(
  storage: SyntheticStorage,
  body: (state: Store) => Effect.Effect<A, StateStoreError>,
  options: Partial<SettledFirstCreateStateOptions> = {}
) =>
  storeFor(storage, options).pipe(
    Effect.flatMap(body),
    Effect.scoped,
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.runPromiseExit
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
const generationsOf = (storage: SyntheticStorage, pr = prNumber) =>
  Object.fromEntries(
    allIds.map((id) => [
      id,
      storage.objects.get(rowKeyOf(id, pr))?.generation ?? "",
    ])
  );
const stageObjects = (storage: SyntheticStorage, pr: number) =>
  [...storage.objects].filter(([name]) => name.startsWith(prefixOf(pr)));

/** Every request stays inside one PR's stage, authorized and conditional. */
const expectConfined = (calls: ReadonlyArray<SyntheticCall>, pr = prNumber) => {
  const objectPath = `/storage/v1/b/${bucket}/o`;
  const keys = [...allIds.map((id) => rowKeyOf(id, pr)), leaseKeyOf(pr)];
  for (const { method, url, init } of calls) {
    expect(url.origin).toBe("https://storage.googleapis.com");
    expect(new Headers(init.headers).get("authorization")).toBe(
      `Bearer ${syntheticToken}`
    );
    expect(init.redirect).toBe("error");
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

describe("the publishing declaration", () => {
  test("adds exactly the enqueue grants to the settled stage", () => {
    expect(Object.isFrozen(grantIds)).toBe(true);
    expect(grantIds).toEqual([
      "PreviewEnvironmentQueueCacheInvalidationEnqueuerApi",
      "PreviewEnvironmentQueueCacheInvalidationEnqueuerWorker",
      "PreviewEnvironmentQueueEmailAutomationUnitEnqueuerWorker",
      "PreviewEnvironmentQueuePaidFulfillmentEnqueuerApi",
      "PreviewEnvironmentQueuePaidFulfillmentEnqueuerWorker",
      "PreviewEnvironmentQueueLatePaymentRecoveryEnqueuerApi",
      "PreviewEnvironmentQueueLatePaymentRecoveryEnqueuerWorker",
      "PreviewEnvironmentQueueReservationHoldCleanupEnqueuerApi",
    ]);
    expect(settledIds).toHaveLength(26);
    expect(settledIds).toEqual(
      expect.arrayContaining([
        "PreviewEnvironmentSettingsSecret",
        "PreviewEnvironmentSettingsSecretAccessorApi",
        "PreviewEnvironmentSettingsSecretAccessorWorker",
      ])
    );
    expect(Object.keys(draining.resources).sort()).toEqual(
      [...settledIds].sort()
    );
    expect(Object.keys(publishing.resources).sort()).toEqual(
      [...allIds].sort()
    );
    for (const id of grantIds) {
      expect(publishing.resources[id]?.Type).toBe("GCP.IAM.Member");
    }
    // No row of either declaration gains or loses an edge through bindings.
    expect(
      Object.values({ ...draining.bindings, ...publishing.bindings }).flat()
    ).toEqual([]);
  });

  test("records precisely the declared new edges on queues and runtime accounts", () => {
    expect(Object.isFrozen(previewPublishingDependents)).toBe(true);
    expect(Object.keys(previewPublishingDependents).sort()).toEqual(
      [...settledIds].sort()
    );
    for (const id of settledIds) {
      expect(Object.isFrozen(previewPublishingDependents[id])).toBe(true);
      expect([...(previewPublishingDependents[id] ?? [])].sort()).toEqual(
        addedEdges(id).sort()
      );
      // Publishing never drops an edge the earlier deploys recorded.
      expect(publishing.downstream.get(id)).toEqual(
        expect.arrayContaining(draining.downstream.get(id) ?? [])
      );
    }
    expect(settledIds.filter((id) => addedEdges(id).length > 0).sort()).toEqual(
      [
        accountApi,
        accountWorker,
        queue,
        "PreviewEnvironmentQueueEmailAutomationUnit",
        "PreviewEnvironmentQueuePaidFulfillment",
        "PreviewEnvironmentQueueLatePaymentRecovery",
        holdQueue,
      ].sort()
    );
    // No grant depends on another grant or on a service.
    for (const id of grantIds) {
      expect(publishing.downstream.get(id)).toEqual([]);
      expect(publishing.upstream.get(id)).toHaveLength(2);
    }
  });

  test("grants each queue's enqueuer role to its own runtime account", async () => {
    const outputs: Readonly<
      Record<string, { readonly name: string; readonly email?: string }>
    > = serviceOutputsFor(prNumber);
    const env = previewEnvironmentResources({
      repositoryId: deskohubRepositoryId,
      prNumber,
    });
    for (const id of grantIds) {
      const [queueId = "", account = ""] = publishing.upstream.get(id) ?? [];
      const props = await resolve(publishing.resources[id]?.Props, outputs);
      expect(id.startsWith(`${queueId}Enqueuer`)).toBe(true);
      expect(props).toEqual({
        kind: "cloudtasks.queue",
        name: outputs[queueId]?.name,
        role: "roles/cloudtasks.enqueuer",
        member: `serviceAccount:${outputs[account]?.email}`,
      });
      expect([env.service_accounts.api, env.service_accounts.worker]).toContain(
        outputs[account]?.email ?? ""
      );
    }
    // Hold cleanup narrows its contract to the API.
    expect(previewPublishingDependents[holdQueue]).toEqual([
      `${holdQueue}EnqueuerApi`,
    ]);
  });

  test("leaves every settled resource's props as the earlier deploys applied them", async () => {
    const outputs = serviceOutputsFor(prNumber);
    for (const id of settledIds) {
      expect(publishing.resources[id]?.Type).toBe(draining.resources[id]?.Type);
      expect(await resolve(publishing.resources[id]?.Props, outputs)).toEqual(
        await resolve(draining.resources[id]?.Props, outputs)
      );
    }
  });
});

describe("the first publishing deploy", () => {
  test("creates every grant, advances only the queues and runtime accounts and confirms the stage", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedSettled(storage);
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const listed = yield* state.list(stageRequest());
          const rows = yield* planRows(state);
          yield* setGrants(state, "creating");
          const pending = yield* Effect.forEach(grantIds, (id) =>
            state.ownsPending(id)
          );
          const early = state.confirmed();
          yield* commitDownstream(state, rows);
          yield* setGrants(state, "created");
          const settled = yield* Effect.forEach(grantIds, (id) =>
            state.ownsPending(id)
          );
          return {
            listed,
            pending,
            early,
            settled,
            confirmed: state.confirmed(),
          };
        }),
      { generations: receipt }
    );
    const value = finished(exit);
    expect([...value.listed].sort()).toEqual([...settledIds].sort());
    expect(value.pending.every(Boolean)).toBe(true);
    expect(value.early).toBeUndefined();
    expect(value.settled.some(Boolean)).toBe(false);
    expect(Object.isFrozen(value.confirmed)).toBe(true);
    expect(value.confirmed).toEqual(generationsOf(storage));
    for (const id of settledIds) {
      const changed = addedEdges(id).length > 0;
      expect(value.confirmed?.[id] === receipt[id]).toBe(!changed);
      expect(
        storage.calls
          .filter(isRowUpload(id))
          .map((call) => call.url.searchParams.get("ifGenerationMatch"))
      ).toEqual(changed ? [receipt[id] ?? ""] : []);
      expect(JSON.parse(storage.objects.get(rowKeyOf(id))?.text ?? "")).toEqual(
        {
          ...rowValue(id, "created", publishing.downstream.get(id)),
          namespace: undefined,
        }
      );
    }
    for (const id of grantIds) {
      expect(
        storage.calls
          .filter(isRowUpload(id))
          .map((call) => call.url.searchParams.get("ifGenerationMatch"))
      ).toEqual(["0", expect.stringMatching(/^[1-9][0-9]*$/)]);
    }
    expect(storage.objects.has(leaseKey)).toBe(false);
    expect(storage.calls.some((call) => call.method === "DELETE")).toBe(true);
    expectConfined(storage.calls);
  });

  test("withholds confirmation until every queue and runtime account recorded its grants", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedSettled(storage);
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(state);
          yield* setGrants(state, "created");
          const unrecorded = state.confirmed();
          const { [holdQueue]: _, ...others } = Object.fromEntries(rows);
          yield* commitDownstream(state, new Map(Object.entries(others)));
          return { unrecorded, partial: state.confirmed() };
        }),
      { generations: receipt }
    );
    const value = finished(exit);
    expect(value.unrecorded).toBeUndefined();
    expect(value.partial).toBeUndefined();
  });

  test("keeps a concurrent sibling PR's deploy in its own stage", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedSettled(storage);
    const siblingReceipt = seedSettled(storage, sibling);
    const deployOf = (pr: number, generations: Record<string, string>) =>
      run(
        storage,
        (state) =>
          deploy(state, pr).pipe(
            Effect.andThen(
              Effect.sync(() => ({
                confirmed: state.confirmed(),
              }))
            )
          ),
        { prNumber: pr, generations }
      );
    const [own, other] = await Promise.all([
      deployOf(prNumber, receipt),
      deployOf(sibling, siblingReceipt),
    ]);
    expect(finished(own).confirmed).toEqual(generationsOf(storage));
    expect(finished(other).confirmed).toEqual(generationsOf(storage, sibling));
    expect(stageObjects(storage, prNumber)).toHaveLength(allIds.length);
    expect(stageObjects(storage, sibling)).toHaveLength(allIds.length);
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
    expectConfined(byStage(prNumber));
    expectConfined(byStage(sibling), sibling);
  });
});

describe("the receipt", () => {
  const receiptOf = () => seedSettled(syntheticStorage(bucket));
  const without = (id: string) => {
    const { [id]: _, ...rest } = receiptOf();
    return rest;
  };
  const invalid: ReadonlyArray<[string, () => Record<string, string>]> = [
    [
      "the foundation receipt alone",
      () => {
        const receipt = receiptOf();
        return Object.fromEntries(
          foundationIds.map((id) => [id, receipt[id] ?? ""])
        );
      },
    ],
    ["a missing foundation row", () => without(queue)],
    ["a missing service row", () => without(serviceApi)],
    ["a missing frontend grant", () => without(serviceIds.at(-1) ?? "")],
    ["a grant generation", () => ({ ...receiptOf(), [grantApi]: "5" })],
    ["an unknown row", () => ({ ...receiptOf(), Unknown: "5" })],
    ["a generation 0", () => ({ ...receiptOf(), [serviceApi]: "0" })],
  ];

  for (const [name, generations] of invalid) {
    test(`refuses ${name} before any request`, async () => {
      const storage = syntheticStorage(bucket);
      const exit = await run(storage, (state) => state.list(stageRequest()), {
        generations: generations(),
      });
      expect(failureOf(exit).message).toBe(failures.scope);
      expect(storage.calls).toHaveLength(0);
    });
  }

  test("refuses a stage missing a settled row or holding a grant before the deploy", async () => {
    const changes: ReadonlyArray<(storage: SyntheticStorage) => void> = [
      (storage) => storage.objects.delete(rowKeyOf(serviceApi)),
      (storage) =>
        storage.put(
          rowKeyOf(grantApi),
          JSON.stringify(rowValue(grantApi, "created"))
        ),
    ];
    for (const change of changes) {
      const storage = syntheticStorage(bucket);
      const receipt = seedSettled(storage);
      change(storage);
      const exit = await run(
        storage,
        (state) =>
          Effect.gen(function* () {
            const listed = yield* Effect.exit(state.list(stageRequest()));
            const write = yield* Effect.exit(
              setGrant(state, grantWorker, "creating")
            );
            return { listed, write, confirmed: state.confirmed() };
          }),
        { generations: receipt }
      );
      const value = finished(exit);
      expect(failureOf(value.listed).message).toBe(failures.changing);
      expect(Exit.isFailure(value.write)).toBe(true);
      expect(value.confirmed).toBeUndefined();
      expect(rowUploads(storage.calls)).toHaveLength(0);
    }
  });
});

describe("settled rows", () => {
  /** Read and commit just the row under test. The deploy tests plan all rows. */
  const commitOf = async (
    id: string,
    edit: (row: ResourceState) => ResourceState
  ) => {
    const storage = syntheticStorage(bucket);
    const receipt = seedSettled(storage);
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const row = yield* state.get(rowRequest(id));
          if (!row || row.kind === "action")
            return yield* Effect.die("missing row");
          const write = yield* Effect.exit(
            state.set({ ...rowRequest(id), value: edit(row) })
          );
          const after = yield* Effect.exit(
            setGrant(state, grantApi, "creating")
          );
          return { write, after, confirmed: state.confirmed() };
        }),
      { generations: receipt }
    );
    return { ...finished(exit), receipt, storage };
  };

  for (const grant of grantIds) {
    test(`rejects every undeclared dependency on ${grant} and closes`, async () => {
      // Only its queue and runtime account have an edge to this grant.
      const unrelated = settledIds.filter(
        (id) => !addedEdges(id).includes(grant)
      );
      expect(unrelated).toHaveLength(settledIds.length - 2);
      for (const id of unrelated) {
        const { write, after, confirmed, receipt, storage } = await commitOf(
          id,
          (row) => ({
            ...row,
            downstream: [...(publishing.downstream.get(id) ?? []), grant],
          })
        );
        expect(failureOf(write).message).toBe(failures.scope);
        expect(failureOf(after).message).toBe(failures.closed);
        expect(confirmed).toBeUndefined();
        expect(storage.objects.get(rowKeyOf(id))?.generation).toBe(receipt[id]);
        expect(rowUploads(storage.calls)).toHaveLength(0);
      }
    });
  }

  const refused: ReadonlyArray<
    [string, string, (row: ResourceState) => ResourceState]
  > = [
    [
      "a queue that records only one of its enqueuers",
      queue,
      (row) => ({ ...row, downstream: [...row.downstream, grantApi] }),
    ],
    [
      "a runtime account that records another runtime's grant",
      accountApi,
      (row) => ({
        ...row,
        downstream: [
          ...(publishing.downstream.get(accountApi) ?? []),
          grantWorker,
        ],
      }),
    ],
    ["an unchanged service row", serviceApi, (row) => ({ ...row })],
    [
      "a service row that changes anything else",
      serviceApi,
      (row) => ({ ...row, props: { note: "publishing" } }),
    ],
    [
      "a runtime account that drops a recorded edge",
      accountApi,
      (row) => ({ ...row, downstream: addedEdges(accountApi) }),
    ],
    [
      "a queue grant to a worker the contract leaves out",
      holdQueue,
      (row) => ({
        ...row,
        downstream: [
          ...row.downstream,
          `${holdQueue}EnqueuerApi`,
          `${holdQueue}EnqueuerWorker`,
        ],
      }),
    ],
  ];

  for (const [name, id, edit] of refused) {
    test(`refuse ${name} and close`, async () => {
      const { write, after, confirmed, receipt, storage } = await commitOf(
        id,
        edit
      );
      expect(failureOf(write).message).toBe(failures.scope);
      expect(failureOf(after).message).toBe(failures.closed);
      expect(confirmed).toBeUndefined();
      expect(storage.objects.get(rowKeyOf(id))?.generation).toBe(receipt[id]);
      expect(rowUploads(storage.calls)).toHaveLength(0);
    });
  }

  test("accept a runtime account's grants in any order, once", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedSettled(storage);
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const row = (yield* planRows(state)).get(accountWorker);
          if (!row) return yield* Effect.die("missing row");
          const edges = publishing.downstream.get(accountWorker) ?? [];
          yield* noopCommit(state, row, [...edges].reverse());
          return yield* Effect.exit(noopCommit(state, row, edges));
        }),
      { generations: receipt }
    );
    expect(failureOf(finished(exit)).message).toBe(failures.scope);
    expect(
      storage.calls
        .filter(isRowUpload(accountWorker))
        .map((call) => call.url.searchParams.get("ifGenerationMatch"))
    ).toEqual([receipt[accountWorker] ?? ""]);
  });

  test("never take part in ownership checks", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedSettled(storage);
    for (const id of [
      queue,
      accountApi,
      serviceApi,
      serviceIds.at(-1) ?? "",
      `${holdQueue}EnqueuerWorker`,
      previewRegistryLogicalId,
    ]) {
      const exit = await run(storage, (state) => state.ownsPending(id), {
        generations: receipt,
      });
      expect(failureOf(exit).message).toBe(failures.scope);
    }
    expect(storage.calls).toHaveLength(0);
  });
});

describe("conflicts", () => {
  test("close when a queue's edge-adding write loses its precondition", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedSettled(storage);
    storage.intercept((call) => {
      if (isRowUpload(queue)(call)) {
        storage.put(
          rowKeyOf(queue),
          storage.objects.get(rowKeyOf(queue))?.text ?? ""
        );
      }
      return undefined;
    });
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(state);
          yield* setGrant(state, grantApi, "creating");
          const write = yield* Effect.exit(commitDownstream(state, rows));
          return {
            write,
            owns: yield* state.ownsPending(grantApi),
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

  test("close when a grant row appears during its create", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedSettled(storage);
    storage.intercept((call) => {
      if (
        isRowUpload(grantWorker)(call) &&
        !storage.objects.has(rowKeyOf(grantWorker))
      ) {
        storage.put(
          rowKeyOf(grantWorker),
          JSON.stringify(rowValue(grantWorker, "creating"))
        );
      }
      return undefined;
    });
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          yield* planRows(state);
          const write = yield* Effect.exit(
            setGrant(state, grantWorker, "creating")
          );
          const after = yield* Effect.exit(
            setGrant(state, grantApi, "creating")
          );
          return { write, after, confirmed: state.confirmed() };
        }),
      { generations: receipt }
    );
    const value = finished(exit);
    expect(failureOf(value.write).message).toBe(failures.conflict);
    expect(failureOf(value.after).message).toBe(failures.closed);
    expect(value.confirmed).toBeUndefined();
  });
});

describe("the lease", () => {
  const foreignLease = () =>
    JSON.stringify({ token: "another-deploy", expiresAt: Date.now() + 60_000 });

  test("writes nothing while another deploy holds the stage and leaves its lease", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedSettled(storage);
    const held = storage.put(leaseKey, foreignLease());
    const exit = await run(
      storage,
      (state) => setGrant(state, grantApi, "creating"),
      {
        generations: receipt,
      }
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(rowUploads(storage.calls)).toHaveLength(0);
    expect(storage.objects.get(leaseKey)).toEqual(held);
    expect(storage.calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  test("owns no pending grant once another deploy takes the lease", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedSettled(storage);
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          yield* setGrant(state, grantApi, "creating");
          const before = yield* state.ownsPending(grantApi);
          storage.put(leaseKey, foreignLease());
          return { before, after: yield* state.ownsPending(grantApi) };
        }),
      { generations: receipt }
    );
    expect(finished(exit)).toEqual({ before: true, after: false });
  });
});

describe("the store", () => {
  const refused: ReadonlyArray<
    [string, (state: StateService) => Effect.Effect<unknown, StateStoreError>]
  > = [
    ["queue row deletes", (state) => state.delete(rowRequest(queue))],
    ["service row deletes", (state) => state.delete(rowRequest(serviceApi))],
    ["grant row deletes", (state) => state.delete(rowRequest(grantApi))],
    ["stage deletes", (state) => state.deleteStack(stageRequest())],
    ["stack outputs", (state) => state.getOutput(stageRequest())],
    [
      "stack output writes",
      (state) => state.setOutput({ ...stageRequest(), value: {} }),
    ],
    ["stage listings", (state) => state.listStages(stack)],
    [
      "the registry stack",
      (state) =>
        state.get({
          stack: previewRegistryStack,
          stage: stageOf(prNumber),
          fqn: previewRegistryLogicalId,
        }),
    ],
    ["a sibling PR's row", (state) => state.get(rowRequest(queue, sibling))],
    [
      "a grant the contract leaves out",
      (state) => setGrant(state, `${holdQueue}EnqueuerWorker`, "creating"),
    ],
  ];

  for (const [name, operation] of refused) {
    test(`refuses ${name}`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seedSettled(storage);
      seedSettled(storage, sibling);
      const before = new Map(storage.objects);
      const exit = await run(storage, operation, { generations: receipt });
      expect(failureOf(exit).message).toBe(failures.scope);
      expect(new Map(storage.objects)).toEqual(before);
      expect(rowUploads(storage.calls)).toHaveLength(0);
      // Only this store's own lease is ever deleted.
      expectConfined(storage.calls);
    });
  }

  test("refuses a stage holding a grant outside the contract", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedSettled(storage);
    storage.put(rowKeyOf(`${holdQueue}EnqueuerWorker`), "{}");
    const exit = await run(storage, (state) => state.list(stageRequest()), {
      generations: receipt,
    });
    expect(failureOf(exit).message).toBe(failures.foreign);
  });

  test("keeps provider answers and credentials out of its errors", async () => {
    const marker = "provider-secret-marker";
    const storage = syntheticStorage(bucket);
    const receipt = seedSettled(storage);
    storage.intercept(
      () =>
        new Response(
          JSON.stringify({ error: { message: `${marker} ${syntheticToken}` } }),
          { status: 403 }
        )
    );
    const error = failureOf(
      await run(storage, (state) => setGrant(state, grantApi, "creating"), {
        generations: receipt,
      })
    );
    const shown = `${JSON.stringify(error)} ${String(error)} ${error.message}`;
    expect(Object.values(failures)).toContain(error.message);
    expect(shown).not.toContain(marker);
    expect(shown).not.toContain(syntheticToken);
  });
});
