import { describe, expect, test } from "bun:test";
import {
  previewFoundationLogicalIds as foundationIds,
  previewInitialServiceLogicalIds as ids,
  previewEnvironmentResources,
  previewEnvironmentState,
  previewFrontendGrantLogicalId,
  previewRegistryLogicalId,
  previewRegistryStack,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { previewDatabaseEndpoint } from "@deskohub/workspace-cloud-run/preview-generation";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Alchemy from "alchemy";
import { resolveUpstream } from "alchemy/Output";
import type {
  CreatingResourceState,
  ResourceState,
} from "alchemy/State/ResourceState";
import { type StateService, StateStoreError } from "alchemy/State/State";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import { evaluate } from "../stack-evaluation.test-utils";
import {
  previewAction as action,
  scope as environmentScope,
} from "./preview-environment.test-utils";
import { declarePreviewEnvironmentServices } from "./preview-environment-services";
import type { PreviewServiceBindings } from "./preview-environment-target";
import type { FirstCreateChecks } from "./preview-first-create-state";
import { makePreviewFoundationState } from "./preview-foundation-state";
import {
  previewInitialServiceStateFailures as failures,
  makePreviewInitialServiceState,
  type PreviewInitialServiceStateOptions,
} from "./preview-initial-service-state";
import { makePreviewRegistryState } from "./preview-registry-state";
import {
  type SyntheticCall,
  type SyntheticStorage,
  syntheticStorage,
  syntheticToken,
} from "./preview-registry-state.test-utils";

const prNumber = 1878;
const bucket = previewEnvironmentState.bucket;
const stack = previewEnvironmentState.stack;
const [api = "", tasks = ""] = Object.values(previewServiceLogicalIds);
const accountApi = "PreviewEnvironmentAccountApi";
const accountWorker = "PreviewEnvironmentAccountWorker";
const queue = "PreviewEnvironmentQueueCacheInvalidation";

const stageOf = (pr: number) =>
  previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: pr,
  }).environment_id;
const prefixOf = (pr = prNumber) => `${stack}/${stageOf(pr)}/`;
const rowKeyOf = (logicalId: string, pr = prNumber) =>
  `${prefixOf(pr)}${logicalId}.json`;
const leaseKey = `${prefixOf()}__lease__.json`;
const stageRequest = (pr = prNumber) => ({ stack, stage: stageOf(pr) });
const rowRequest = (logicalId: string, pr = prNumber) => ({
  ...stageRequest(pr),
  fqn: logicalId,
});
const allIds = [...foundationIds, ...ids];

// The services declaration's prop edges, as Alchemy's plan derives them.
const { planPreviewRollout } = await action("rollout-plan");
const {
  input: planInput,
  inventoryOf,
  observation,
  absent,
} = await action("rollout-plan.test-utils");
const { exactApprovalRow } = await action("approval-record");

const declaredDownstream = async () => {
  const env = environmentScope(prNumber);
  const sha = "a".repeat(40);
  const endpoint = previewDatabaseEndpoint(
    `postgresql://ep-synthetic-${prNumber}.example.neon.tech/neondb`
  );
  if (!endpoint) throw new Error("Invalid synthetic endpoint");
  const current = observation(prNumber, sha);
  const rollout = await planPreviewRollout(
    planInput(
      prNumber,
      sha,
      inventoryOf({
        ...current,
        services: { ...current.services, api: absent },
      })
    )
  );
  const input: PreviewServiceBindings = {
    callback: { originDigest: "7".repeat(64) },
    approval: exactApprovalRow({
      repository_id: "1015951989",
      pr_number: String(prNumber),
      head_sha: sha,
      head_ref: `feat/pr-${prNumber}`,
      vercel_deployment_id: `dpl_pr${prNumber}`,
      neon_project_id: "test-sandbox",
      neon_branch_id: `br-pr-${prNumber}`,
    }),
    rollout,
    database: {
      secretId: `${env.environment_id}-database`,
      version: "4",
      endpoint,
      neonProjectId: "test-sandbox",
      neonBranchId: `br-pr-${prNumber}`,
    },
  };
  const { exit, resources } = await evaluate(
    declarePreviewEnvironmentServices(input, "draining").pipe(
      Effect.provideService(Alchemy.Stage, env.state.stage)
    ),
    { name: env.state.stack, stage: env.state.stage }
  );
  if (exit._tag !== "Success") throw new Error(`Declaration failed: ${exit}`);
  const downstream = new Map<string, Array<string>>(
    Object.keys(resources).map((id) => [id, []])
  );
  for (const [id, entry] of Object.entries(resources)) {
    for (const up of Object.keys(resolveUpstream(entry.Props))) {
      if (up !== id) downstream.get(up)?.push(id);
    }
  }
  return downstream;
};
const declared = await declaredDownstream();
const newIds = new Set(ids);
/** A foundation row's dependents as the foundation deploy recorded them. */
const foundationDownstream = (id: string) =>
  (declared.get(id) ?? []).filter((edge) => !newIds.has(edge));
const serviceEdges = (id: string) =>
  (declared.get(id) ?? []).filter((edge) => newIds.has(edge));

const rowValue = (
  logicalId: string,
  status: "creating" | "created",
  downstream: ReadonlyArray<string> = [],
  note = "first"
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
    props: { note },
    removalPolicy: "destroy",
    providerMode: "live",
  };
  return status === "creating"
    ? { ...base, status }
    : { ...base, status, attr: { note } };
};

/** The confirmed foundation, as the foundation deploy left it. */
const seedFoundation = (storage: SyntheticStorage, pr = prNumber) =>
  Object.fromEntries(
    foundationIds.map((id) => [
      id,
      storage.put(
        rowKeyOf(id, pr),
        JSON.stringify(rowValue(id, "created", foundationDownstream(id)))
      ).generation,
    ])
  );

type Store = StateService & FirstCreateChecks;

const setRow = (
  state: StateService,
  logicalId: string,
  status: "creating" | "created"
) =>
  state.set({
    ...rowRequest(logicalId),
    value: rowValue(logicalId, status),
  });

const setNew = (state: StateService, status: "creating" | "created") =>
  Effect.forEach(ids, (id) => setRow(state, id, status), {
    concurrency: "unbounded",
    discard: true,
  });

const sameSet = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((edge) => b.includes(edge));

/** Apply's noop commit: the persisted row with the plan's downstream. */
const noopCommit = (
  state: StateService,
  row: ResourceState,
  downstream: ReadonlyArray<string>
) =>
  state.set({
    ...rowRequest(row.logicalId),
    value: {
      ...row,
      resourceType: row.resourceType,
      removalPolicy: row.removalPolicy,
      downstream: [...downstream],
    },
  });

/** Reads every declared row, as Alchemy's plan does. */
const planRows = (state: StateService) =>
  Effect.forEach(allIds, (id) => state.get(rowRequest(id)), {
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

/** Commits each foundation row whose declared downstream changed. */
const commitDownstream = (
  state: StateService,
  rows: ReadonlyMap<string, ResourceState>
) =>
  Effect.forEach(
    foundationIds,
    (id) => {
      const row = rows.get(id);
      const next = declared.get(id) ?? [];
      return row && !sameSet(row.downstream, next)
        ? noopCommit(state, row, next)
        : Effect.void;
    },
    { concurrency: "unbounded", discard: true }
  );

const run = <A>(
  storage: SyntheticStorage,
  body: (state: Store) => Effect.Effect<A, StateStoreError>,
  {
    generations = {},
    ...options
  }: Partial<PreviewInitialServiceStateOptions> = {}
) =>
  Effect.gen(function* () {
    const state = yield* makePreviewInitialServiceState({
      prNumber,
      accessToken: Redacted.make(syntheticToken),
      request: storage.request,
      ...options,
      generations,
    });
    return yield* body(state);
  }).pipe(
    Effect.scoped,
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.runPromiseExit
  );

const finished = <A, E>(exit: Exit.Exit<A, E>) => {
  if (!Exit.isSuccess(exit)) throw new Error("Expected the run to finish");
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

const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
};

const isRowUpload = (logicalId: string) => (call: SyntheticCall) =>
  call.method === "POST" &&
  call.url.searchParams.get("name") === rowKeyOf(logicalId);
const rowUploads = (calls: ReadonlyArray<SyntheticCall>) =>
  calls.filter(
    (call) =>
      call.method === "POST" && call.url.searchParams.get("name") !== leaseKey
  );
const generationsOf = (
  storage: SyntheticStorage,
  list: ReadonlyArray<string> = allIds
) =>
  Object.fromEntries(
    list.map((id) => [id, storage.objects.get(rowKeyOf(id))?.generation ?? ""])
  );

/** Every request stays inside the PR's stage, authorized and conditional. */
const expectConfined = (calls: ReadonlyArray<SyntheticCall>) => {
  const objectPath = `/storage/v1/b/${bucket}/o`;
  const keys = [...allIds.map((id) => rowKeyOf(id)), leaseKey];
  for (const { method, url, init } of calls) {
    expect(url.origin).toBe("https://storage.googleapis.com");
    expect(new Headers(init.headers).get("authorization")).toBe(
      `Bearer ${syntheticToken}`
    );
    expect(init.redirect).toBe("error");
    if (method === "GET" && url.pathname === objectPath) {
      expect(url.searchParams.get("prefix")).toBe(prefixOf());
      expect(url.searchParams.get("maxResults")).toBe(
        String(allIds.length + 2)
      );
    } else if (method === "POST") {
      expect(url.pathname).toBe(`/upload${objectPath}`);
      expect(keys).toContain(url.searchParams.get("name") ?? "");
      expect(url.searchParams.get("ifGenerationMatch")).toMatch(
        /^(0|[1-9][0-9]*)$/
      );
    } else {
      expect(["GET", "DELETE"]).toContain(method);
      const key = decodeURIComponent(url.pathname.slice(objectPath.length + 1));
      expect(method === "DELETE" ? [leaseKey] : keys).toContain(key);
      expect(
        url.searchParams.get(
          method === "DELETE" ? "ifGenerationMatch" : "generation"
        )
      ).toMatch(/^[1-9][0-9]*$/);
    }
  }
};

describe("the first service deploy", () => {
  test("creates the services, their invocation grants and the frontend grant", () => {
    expect(Object.isFrozen(ids)).toBe(true);
    expect([...ids].sort()).toEqual(
      [
        ...Object.values(previewServiceLogicalIds),
        ...Object.values(previewServiceLogicalIds).map((id) => `${id}Invoker`),
        previewFrontendGrantLogicalId,
      ].sort()
    );
    expect([...declared.keys()].sort()).toEqual([...allIds].sort());
    // Only accounts and reader grants gain service dependents.
    expect(
      foundationIds.filter((id) => serviceEdges(id).length > 0).sort()
    ).toEqual(
      [
        "PreviewEnvironmentAccountApi",
        "PreviewEnvironmentAccountWorker",
        "PreviewEnvironmentAccountFrontendInvoker",
        "PreviewEnvironmentAccountTasksInvoker",
        "PreviewEnvironmentAccountSchedulerInvoker",
        "PreviewEnvironmentDatabaseSecretAccessorApi",
        "PreviewEnvironmentDatabaseSecretAccessorWorker",
        "PreviewEnvironmentSettingsSecretAccessorApi",
        "PreviewEnvironmentSettingsSecretAccessorWorker",
      ].sort()
    );
  });

  test("creates every new row, adds the declared edges and confirms the whole stage", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedFoundation(storage);
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const listed = yield* state.list(stageRequest());
          const rows = yield* planRows(state);
          yield* setNew(state, "creating");
          const pending = yield* Effect.forEach(ids, (id) =>
            state.ownsPending(id)
          );
          const early = state.confirmed();
          yield* commitDownstream(state, rows);
          yield* setNew(state, "created");
          const confirmed = state.confirmed();
          const settled = yield* Effect.forEach(ids, (id) =>
            state.ownsPending(id)
          );
          return { listed, pending, early, confirmed, settled };
        }),
      { generations: receipt }
    );
    const value = finished(exit);
    expect([...value.listed].sort()).toEqual([...foundationIds].sort());
    expect(value.pending.every(Boolean)).toBe(true);
    expect(value.early).toBeUndefined();
    expect(value.settled.some(Boolean)).toBe(false);
    expect(Object.isFrozen(value.confirmed)).toBe(true);
    expect(value.confirmed).toEqual(generationsOf(storage));
    for (const id of foundationIds) {
      const stored = JSON.parse(storage.objects.get(rowKeyOf(id))?.text ?? "");
      const changed = serviceEdges(id).length > 0;
      expect(value.confirmed?.[id] === receipt[id]).toBe(!changed);
      expect(stored).toEqual({
        ...rowValue(id, "created", declared.get(id)),
        namespace: undefined,
      });
      const uploads = storage.calls.filter(isRowUpload(id));
      expect(
        uploads.map((call) => call.url.searchParams.get("ifGenerationMatch"))
      ).toEqual(changed ? [receipt[id] ?? ""] : []);
    }
    for (const id of ids) {
      expect(
        storage.calls
          .filter(isRowUpload(id))
          .map((call) => call.url.searchParams.get("ifGenerationMatch"))
      ).toEqual(["0", expect.stringMatching(/^[1-9][0-9]*$/)]);
    }
    expect(storage.objects.has(leaseKey)).toBe(false);
    expectConfined(storage.calls);
  });

  test("requires every expected dependency even after all rows were read and all new resources created", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedFoundation(storage);
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          yield* setNew(state, "created");
          const unread = state.confirmed();
          yield* planRows(state);
          return { unread, read: state.confirmed() };
        }),
      { generations: receipt }
    );
    const value = finished(exit);
    expect(value.unread).toBeUndefined();
    expect(value.read).toBeUndefined();
  });
});

describe("foundation rows", () => {
  /** Plans, then commits `edit` of one foundation row's planned value. */
  const commitOf = (
    id: string,
    edit: (row: ResourceState) => ResourceState,
    storage = syntheticStorage(bucket)
  ) => {
    const receipt = seedFoundation(storage);
    return run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(state);
          const row = rows.get(id);
          if (!row) return yield* Effect.die("missing row");
          const write = yield* Effect.exit(
            state.set({ ...rowRequest(id), value: edit(row) })
          );
          const after = yield* Effect.exit(setRow(state, api, "creating"));
          return { write, after, confirmed: state.confirmed(), storage };
        }),
      { generations: receipt }
    ).then((exit) => ({ ...finished(exit), receipt, storage }));
  };

  const refusedEdits: ReadonlyArray<
    [string, string, (row: ResourceState) => ResourceState]
  > = [
    [
      "an edge the declaration does not wire to this row",
      accountApi,
      (row) => ({ ...row, downstream: [...row.downstream, tasks] }),
    ],
    [
      "an edge to a row outside the deploy",
      accountApi,
      (row) => ({ ...row, downstream: [...row.downstream, queue] }),
    ],
    [
      "an edge to a row that has none",
      queue,
      (row) => ({ ...row, downstream: [...row.downstream, api] }),
    ],
    ["a dropped edge", accountApi, (row) => ({ ...row, downstream: [api] })],
    [
      "a duplicated edge",
      accountApi,
      (row) => ({ ...row, downstream: [...row.downstream, api, api] }),
    ],
    ["no added edge", accountApi, (row) => ({ ...row })],
    [
      "a changed status",
      accountApi,
      (row) => ({
        ...row,
        status: "updated",
        attr: { note: "first" },
        props: { note: "first" },
        downstream: [...row.downstream, api],
      }),
    ],
    [
      "a changed prop",
      accountApi,
      (row) => ({
        ...row,
        props: { note: "other" },
        downstream: [...row.downstream, api],
      }),
    ],
    [
      "a changed removal policy",
      accountApi,
      (row) => ({
        ...row,
        removalPolicy: "retain",
        downstream: [...row.downstream, api],
      }),
    ],
    [
      "a dropped field",
      accountApi,
      ({ providerMode: _, ...row }) => ({
        ...row,
        downstream: [...row.downstream, api],
      }),
    ],
    [
      "an extra field",
      accountApi,
      (row) => ({
        ...row,
        adoptionBlocked: "migrated-fqn",
        downstream: [...row.downstream, api],
      }),
    ],
    [
      "a downstream that is not a list of FQNs",
      accountApi,
      // A shape outside the type, as a corrupted caller could send it.
      (row) => ({ ...row, downstream: JSON.parse(`["${api}", 1]`) }),
    ],
  ];

  for (const [name, id, edit] of refusedEdits) {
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

  test("accept no new edge the declaration does not wire to the row", async () => {
    const writes = await Promise.all(
      foundationIds.flatMap((id) => {
        const wired = new Set(serviceEdges(id));
        return ids
          .filter((edge) => !wired.has(edge))
          .map((edge) =>
            commitOf(id, (row) => ({
              ...row,
              downstream: [...(declared.get(id) ?? []), edge],
            }))
          );
      })
    );
    expect(writes.length).toBeGreaterThan(foundationIds.length);
    for (const { write } of writes) {
      expect(failureOf(write).message).toBe(failures.scope);
    }
  });

  test("accept the declared edges in any order, at most once", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedFoundation(storage);
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(state);
          const row = rows.get(accountWorker);
          if (!row) return yield* Effect.die("missing row");
          const edges = declared.get(accountWorker) ?? [];
          yield* noopCommit(state, row, [...edges].reverse());
          const again = yield* Effect.exit(noopCommit(state, row, edges));
          return { again, confirmed: state.confirmed() };
        }),
      { generations: receipt }
    );
    const value = finished(exit);
    expect(failureOf(value.again).message).toBe(failures.scope);
    expect(value.confirmed).toBeUndefined();
    expect(storage.calls.filter(isRowUpload(accountWorker))).toHaveLength(1);
    expect(
      storage.calls
        .filter(isRowUpload(accountWorker))[0]
        ?.url.searchParams.get("ifGenerationMatch")
    ).toBe(receipt[accountWorker]);
  });

  test("refuse a partial dependency update that leaves the scheduler out", async () => {
    const { write, after } = await commitOf(accountWorker, (row) => ({
      ...row,
      downstream: [...row.downstream, tasks],
    }));
    expect(failureOf(write).message).toBe(failures.scope);
    expect(failureOf(after).message).toBe(failures.closed);
  });

  test("refuse a write before the row was read and close", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedFoundation(storage);
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const write = yield* Effect.exit(
            state.set({
              ...rowRequest(accountApi),
              value: rowValue(accountApi, "created", declared.get(accountApi)),
            })
          );
          return { write, confirmed: state.confirmed() };
        }),
      { generations: receipt }
    );
    const value = finished(exit);
    expect(failureOf(value.write).message).toBe(failures.scope);
    expect(value.confirmed).toBeUndefined();
    expect(rowUploads(storage.calls)).toHaveLength(0);
  });

  test("never take part in ownership checks", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedFoundation(storage);
    for (const id of [
      accountApi,
      queue,
      previewRegistryLogicalId,
      "Unknown",
      "",
    ]) {
      const exit = await run(storage, (state) => state.ownsPending(id), {
        generations: receipt,
      });
      expect(failureOf(exit).message).toBe(failures.scope);
    }
    expect(storage.calls).toHaveLength(0);
  });

  test("close when the edge-adding write loses its precondition", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedFoundation(storage);
    storage.intercept((call) => {
      if (isRowUpload(accountApi)(call)) {
        storage.put(
          rowKeyOf(accountApi),
          storage.objects.get(rowKeyOf(accountApi))?.text ?? ""
        );
      }
      return undefined;
    });
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(state);
          yield* setRow(state, api, "creating");
          const write = yield* Effect.exit(commitDownstream(state, rows));
          return {
            write,
            owns: yield* state.ownsPending(api),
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
});

describe("drift", () => {
  const drifts: ReadonlyArray<[string, (storage: SyntheticStorage) => void]> = [
    [
      "a foundation row moved",
      (storage) =>
        storage.put(
          rowKeyOf(queue),
          JSON.stringify(rowValue(queue, "created"))
        ),
    ],
    [
      "a foundation row vanished",
      (storage) => storage.objects.delete(rowKeyOf(queue)),
    ],
    [
      "a new row appeared",
      (storage) =>
        storage.put(
          rowKeyOf(tasks),
          JSON.stringify(rowValue(tasks, "creating"))
        ),
    ],
  ];

  for (const [name, change] of drifts) {
    test(`refuses a stage where ${name} before any row write`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seedFoundation(storage);
      change(storage);
      const exit = await run(
        storage,
        (state) =>
          Effect.gen(function* () {
            const listed = yield* Effect.exit(state.list(stageRequest()));
            const write = yield* Effect.exit(setRow(state, api, "creating"));
            return { listed, write, confirmed: state.confirmed() };
          }),
        { generations: receipt }
      );
      const value = finished(exit);
      expect(failureOf(value.listed).message).toBe(failures.changing);
      expect([failures.changing, failures.closed]).toContain(
        failureOf(value.write).message
      );
      expect(value.confirmed).toBeUndefined();
      expect(rowUploads(storage.calls)).toHaveLength(0);
    });

    test(`closes when ${name} mid-deploy`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seedFoundation(storage);
      const exit = await run(
        storage,
        (state) =>
          Effect.gen(function* () {
            const rows = yield* planRows(state);
            yield* setRow(state, api, "creating");
            const held = yield* state.ownsPending(api);
            change(storage);
            const owns = yield* Effect.exit(state.ownsPending(api));
            const write = yield* Effect.exit(commitDownstream(state, rows));
            return { held, owns, write, confirmed: state.confirmed() };
          }),
        { generations: receipt }
      );
      const value = finished(exit);
      expect(value.held).toBe(true);
      expect(failureOf(value.owns).message).toBe(failures.changing);
      expect(Exit.isFailure(value.write)).toBe(true);
      expect(value.confirmed).toBeUndefined();
    });
  }

  test("refuses a foundation row that is not created", async () => {
    const storage = syntheticStorage(bucket);
    seedFoundation(storage);
    storage.put(
      rowKeyOf(queue),
      JSON.stringify(rowValue(queue, "creating", foundationDownstream(queue)))
    );
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const read = yield* Effect.exit(state.get(rowRequest(queue)));
          return { read, confirmed: state.confirmed() };
        }),
      { generations: generationsOf(storage, foundationIds) }
    );
    const value = finished(exit);
    expect(failureOf(value.read).message).toBe(failures.malformed);
    expect(value.confirmed).toBeUndefined();
  });

  test("refuses a foundation row for another logical ID", async () => {
    const storage = syntheticStorage(bucket);
    seedFoundation(storage);
    storage.put(
      rowKeyOf(queue),
      JSON.stringify(rowValue(accountApi, "created"))
    );
    const exit = await run(storage, (state) => state.get(rowRequest(queue)), {
      generations: generationsOf(storage, foundationIds),
    });
    expect(failureOf(exit).message).toBe(failures.malformed);
  });

  test("refuses a read answered at another generation", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedFoundation(storage);
    storage.intercept((call) =>
      call.method === "GET" &&
      call.url.pathname.endsWith(encodeURIComponent(rowKeyOf(queue)))
        ? new Response(storage.objects.get(rowKeyOf(queue))?.text, {
            status: 200,
            headers: { "x-goog-generation": "42" },
          })
        : undefined
    );
    const exit = await run(storage, (state) => state.get(rowRequest(queue)), {
      generations: receipt,
    });
    expect(failureOf(exit).message).toBe(failures.changing);
    expectConfined(storage.calls);
  });

  test("tolerates a listing that races one of its own writes", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedFoundation(storage);
    const listed = gate();
    const released = gate();
    let held = false;
    storage.intercept(async (call) => {
      if (
        !held &&
        call.method === "GET" &&
        call.url.searchParams.has("prefix") &&
        storage.objects.has(rowKeyOf(api))
      ) {
        held = true;
        // Answer from before the write lands.
        const answer = new Response(
          JSON.stringify({
            items: [...storage.objects]
              .filter(([name]) => name.startsWith(prefixOf()))
              .filter(([name]) => name !== rowKeyOf(tasks))
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([name, { generation }]) => ({ name, generation })),
          }),
          { status: 200 }
        );
        listed.open();
        await released.opened;
        return answer;
      }
      return undefined;
    });
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          yield* planRows(state);
          yield* setRow(state, api, "creating");
          const reading = yield* Effect.forkChild(
            Effect.exit(state.list(stageRequest())),
            { startImmediately: true }
          );
          yield* Effect.promise(() => listed.opened);
          yield* setRow(state, tasks, "creating");
          released.open();
          const listing = yield* Fiber.join(reading);
          return { listing, owns: yield* state.ownsPending(tasks) };
        }),
      { generations: receipt }
    );
    const value = finished(exit);
    expect(Exit.isSuccess(value.listing)).toBe(true);
    expect(value.owns).toBe(true);
  });
});

describe("the stage", () => {
  test("ignores a sibling PR's stage and refuses to reach it", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seedFoundation(storage);
    const sibling = Number(`${prNumber}1`);
    seedFoundation(storage, sibling);
    storage.put(
      rowKeyOf(api, sibling),
      JSON.stringify(rowValue(api, "creating"))
    );
    const siblingRows = [...storage.objects].filter(([name]) =>
      name.startsWith(prefixOf(sibling))
    );
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(state);
          yield* setNew(state, "creating");
          yield* commitDownstream(state, rows);
          yield* setNew(state, "created");
          const confirmed = state.confirmed();
          // Reaching another stage would take its lease: that closes the store.
          const other = yield* Effect.exit(
            state.get(rowRequest(accountApi, sibling))
          );
          return { other, confirmed, after: state.confirmed() };
        }),
      { generations: receipt }
    );
    const value = finished(exit);
    expect(failureOf(value.other).message).toBe(failures.scope);
    expect(value.confirmed).toEqual(generationsOf(storage));
    expect(value.after).toBeUndefined();
    expect(
      [...storage.objects].filter(([name]) =>
        name.startsWith(prefixOf(sibling))
      )
    ).toEqual(siblingRows);
    expectConfined(storage.calls);
  });

  for (const key of [
    `${prefixOf()}__stack_output__.json`,
    `${prefixOf()}${previewRegistryLogicalId}.json`,
    `${prefixOf()}PreviewEnvironmentQueueCacheInvalidationEnqueuerApi.json`,
  ]) {
    test(`refuses a stage holding ${key.slice(prefixOf().length)}`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seedFoundation(storage);
      storage.put(key, "{}");
      const exit = await run(storage, (state) => state.list(stageRequest()), {
        generations: receipt,
      });
      expect(failureOf(exit).message).toBe(failures.foreign);
      expect(rowUploads(storage.calls)).toHaveLength(0);
    });
  }
});

describe("the store", () => {
  const refused: ReadonlyArray<
    [string, (state: StateService) => Effect.Effect<unknown, StateStoreError>]
  > = [
    ["stack outputs", (state) => state.getOutput(stageRequest())],
    [
      "stack output writes",
      (state) => state.setOutput({ ...stageRequest(), value: {} }),
    ],
    ["foundation row deletes", (state) => state.delete(rowRequest(queue))],
    ["service row deletes", (state) => state.delete(rowRequest(api))],
    ["stage deletes", (state) => state.deleteStack(stageRequest())],
    ["stack deletes", (state) => state.deleteStack({ stack })],
    ["stage listings", (state) => state.listStages(stack)],
    ["stack listings", (state) => state.listStacks()],
    [
      "the registry stack",
      (state) =>
        state.get({
          stack: previewRegistryStack,
          stage: stageOf(prNumber),
          fqn: previewRegistryLogicalId,
        }),
    ],
    [
      "another stack's service row",
      (state) =>
        state.set({
          ...rowRequest(api),
          stack: previewRegistryStack,
          value: rowValue(api, "creating"),
        }),
    ],
    [
      "a row outside the deploy",
      (state) =>
        state.set({
          ...rowRequest("PreviewEnvironmentQueueCacheInvalidationEnqueuerApi"),
          value: rowValue(
            "PreviewEnvironmentQueueCacheInvalidationEnqueuerApi",
            "creating"
          ),
        }),
    ],
    [
      "a nested FQN",
      (state) =>
        state.set({
          ...rowRequest(`${api}/Child`),
          value: rowValue(`${api}/Child`, "creating"),
        }),
    ],
  ];

  for (const [name, operation] of refused) {
    test(`refuses ${name}`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seedFoundation(storage);
      const before = new Map(storage.objects);
      const exit = await run(storage, operation, { generations: receipt });
      expect(failureOf(exit).message).toBe(failures.scope);
      expect(new Map(storage.objects)).toEqual(before);
      expect(rowUploads(storage.calls)).toHaveLength(0);
    });
  }

  const receiptOf = () => seedFoundation(syntheticStorage(bucket));
  // Shapes outside the type arrive through JSON, as a corrupted caller's would.
  const untyped = (json: string): Readonly<Record<string, string>> =>
    JSON.parse(json);
  const invalidGenerations: ReadonlyArray<
    [string, () => Readonly<Record<string, string>>]
  > = [
    ["no receipt", () => untyped("null")],
    ["an empty receipt", () => ({})],
    [
      "a missing foundation row",
      () => {
        const { [queue]: _, ...rest } = receiptOf();
        return rest;
      },
    ],
    ["an extra row", () => ({ ...receiptOf(), [api]: "5" })],
    ["an unknown row", () => ({ ...receiptOf(), Unknown: "5" })],
    ["generation 0", () => ({ ...receiptOf(), [queue]: "0" })],
    [
      "a numeric generation",
      () => untyped(JSON.stringify({ ...receiptOf(), [queue]: 5 })),
    ],
    ["a padded generation", () => ({ ...receiptOf(), [queue]: "05" })],
    [
      "a symbol key",
      () =>
        Object.defineProperty({ ...receiptOf() }, Symbol("extra"), {
          value: "5",
          enumerable: true,
        }),
    ],
    ["a list", () => untyped(JSON.stringify(Object.values(receiptOf())))],
  ];

  for (const [name, generations] of invalidGenerations) {
    test(`refuses ${name} before any request`, async () => {
      const storage = syntheticStorage(bucket);
      const exit = await run(storage, (state) => state.list(stageRequest()), {
        generations: generations(),
      });
      expect(failureOf(exit).message).toBe(failures.scope);
      expect(storage.calls).toHaveLength(0);
    });
  }

  test("keeps the receipt it was given", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = { ...seedFoundation(storage) };
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          receipt[queue] = "1";
          return yield* state.list(stageRequest());
        }),
      { generations: receipt }
    );
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  test("keeps provider answers and credentials out of its errors", async () => {
    const marker = "provider-secret-marker";
    const storage = syntheticStorage(bucket);
    const receipt = seedFoundation(storage);
    storage.intercept(
      () =>
        new Response(
          JSON.stringify({ error: { message: `${marker} ${syntheticToken}` } }),
          { status: 403 }
        )
    );
    const error = failureOf(
      await run(storage, (state) => state.list(stageRequest()), {
        generations: receipt,
      })
    );
    expect(Object.values(failures)).toContain(error.message);
    expect(JSON.stringify(error)).not.toContain(marker);
    expect(JSON.stringify(error)).not.toContain(syntheticToken);
  });
});

describe("the earlier stores", () => {
  test("ignore a receipt and keep their own rows", async () => {
    const storage = syntheticStorage(bucket);
    const exit = await Effect.gen(function* () {
      const options = {
        prNumber,
        accessToken: Redacted.make(syntheticToken),
        request: storage.request,
        generations: { [queue]: "5" },
      };
      const foundation = yield* makePreviewFoundationState(options);
      const registry = yield* makePreviewRegistryState(options);
      const service = yield* Effect.exit(
        foundation.set({
          ...rowRequest(api),
          value: rowValue(api, "creating"),
        })
      );
      const owns = yield* Effect.exit(foundation.ownsPending(api));
      yield* registry.set({
        stack: previewRegistryStack,
        stage: stageOf(prNumber),
        fqn: previewRegistryLogicalId,
        value: rowValue(previewRegistryLogicalId, "creating"),
      });
      return { service, owns, registry: yield* registry.ownsPending };
    }).pipe(
      Effect.scoped,
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.runPromiseExit
    );
    const value = finished(exit);
    expect(Exit.isFailure(value.service)).toBe(true);
    expect(Exit.isFailure(value.owns)).toBe(true);
    expect(value.registry).toBe(true);
  });
});
