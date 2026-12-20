import { describe, expect, test } from "bun:test";
import {
  desiredPreviewEnvironment,
  previewFoundationLogicalIds as foundationIds,
  previewEnvironmentResources,
  previewEnvironmentState,
  previewServiceInvokerLogicalIds,
  previewServiceLogicalIds,
  previewClosedServiceLogicalIds as serviceIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type { PreviewRole } from "@deskohub/workspace-cloud-run/preview-generation";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import type {
  ResourceState,
  UpdatedResourceState,
  UpdatingReourceState,
} from "alchemy/State/ResourceState";
import { type StateService, StateStoreError } from "alchemy/State/State";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { previewEnvironmentServiceProps } from "./preview-environment-service-props";
import type { PreviewEnvironmentTarget } from "./preview-environment-target";
import {
  checkDuringRenewal,
  renewalOutcomes,
} from "./preview-lease-renewal.test-utils";
import {
  type SyntheticCall,
  type SyntheticStorage,
  syntheticStorage,
  syntheticToken,
} from "./preview-registry-state.test-utils";
import {
  previewServiceChangeStateFailures as failures,
  makePreviewServiceChangeState,
  type PreviewServiceAttributes,
  type PreviewServiceChangeChecks,
  type PreviewServiceChangeStateOptions,
  type PreviewServiceProps,
} from "./preview-service-change-state";

const prNumber = 1878;
const bucket = previewEnvironmentState.bucket;
const stack = previewEnvironmentState.stack;
const roles = [
  "tasks-worker",
  "scheduler-worker",
  "api",
] as const satisfies ReadonlyArray<PreviewRole>;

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

/** The 21 rows of the drained, API-closed stack. */
const ids = [...foundationIds, ...serviceIds];

const headA = "0123456789abcdef0123456789abcdef01234567";
const headB = "fedcba9876543210fedcba9876543210fedcba98";

const targetFor = ({
  pr = prNumber,
  headSha = headA,
  imageFill = "a",
}: {
  readonly pr?: number;
  readonly headSha?: string;
  readonly imageFill?: string;
} = {}): PreviewEnvironmentTarget => {
  const desired = desiredPreviewEnvironment({
    repository_id: deskohubRepositoryId,
    pr_number: pr,
    head_sha: headSha,
    head_ref: "feature/synthetic",
  });
  return {
    desired,
    image: `${desired.resources.image_repository}@sha256:${imageFill.repeat(64)}`,
    deploymentId: `dpl_synthetic${pr}`,
    neonBranchId: `br-synthetic-${pr}`,
    databaseVersion: "3",
    databaseEndpoint: "d".repeat(64),
    callbackOriginDigest: "7".repeat(64),
  };
};

const propsOf = (role: PreviewRole, target = targetFor()) =>
  previewEnvironmentServiceProps(role, target);
const nextPropsOf = (role: PreviewRole) =>
  propsOf(role, targetFor({ headSha: headB, imageFill: "b" }));

/** A value outside its declared type, as a corrupted caller could send it. */
const untyped = <A>(json: string): A => JSON.parse(json);

/** Plain JSON, as the bucket state persists a value. */
const plain = <A>(value: A): A => JSON.parse(JSON.stringify(value));

/** What the Cloud Run provider reads back once `revision` is ready. */
const attrOf = (
  role: PreviewRole,
  revision: string
): PreviewServiceAttributes => {
  const { services, region } = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  const serviceId = services[role];
  const project = "deskohub-workspace-sandbox";
  return {
    name: `projects/${project}/locations/${region}/services/${serviceId}`,
    serviceId,
    project,
    location: region,
    labels: {},
    annotations: {},
    description: undefined,
    uri: `https://${serviceId}.synthetic.run.app`,
    urls: [],
    uid: `uid-${revision}`,
    ingress: "INGRESS_TRAFFIC_ALL",
    invokerIamDisabled: false,
    latestCreatedRevision: revision,
    latestReadyRevision: revision,
    terminalConditionState: "CONDITION_SUCCEEDED",
    reconciling: false,
    generation: "2",
    createTime: undefined,
    updateTime: undefined,
    serviceAccount: undefined,
    serviceAccountUniqueId: undefined,
    managedServiceAccount: false,
    iamGrants: [],
    codeHash: undefined,
  };
};

const roleOfService = (id: string) =>
  roles.find((role) => previewServiceLogicalIds[role] === id);

/** A settled row as Alchemy's Apply persists it. */
const rowValue = (
  logicalId: string,
  status: "created" | "updated" = "created"
): ResourceState => {
  const role = roleOfService(logicalId);
  const props = role ? propsOf(role) : { note: logicalId };
  const attr = role
    ? attrOf(role, propsOf(role).template.revision)
    : { note: logicalId };
  return {
    status,
    namespace: undefined,
    fqn: logicalId,
    logicalId,
    instanceId: `synthetic-${logicalId}`,
    resourceType: role ? "Google.Run.Service" : "Synthetic.Preview",
    providerVersion: 0,
    downstream:
      role === "tasks-worker" || role === "scheduler-worker"
        ? [previewServiceInvokerLogicalIds[role]]
        : [],
    bindings: [],
    props,
    attr,
    removalPolicy: "destroy",
    providerMode: "live",
  };
};

const seed = (
  storage: SyntheticStorage,
  statuses: Readonly<Record<string, "created" | "updated">> = {},
  pr = prNumber
) =>
  Object.fromEntries(
    ids.map((id) => [
      id,
      storage.put(
        rowKeyOf(id, pr),
        JSON.stringify(rowValue(id, statuses[id]), null, 2)
      ).generation,
    ])
  );

type Store = StateService & PreviewServiceChangeChecks;

const run = <A>(
  storage: SyntheticStorage,
  body: (state: Store) => Effect.Effect<A, StateStoreError>,
  options: Partial<PreviewServiceChangeStateOptions> = {}
) => {
  const role = options.role ?? "tasks-worker";
  // Props of a known role, even when the test passes an unknown one.
  const propsRole = roles.find((known) => known === role) ?? "tasks-worker";
  return Effect.gen(function* () {
    const state = yield* makePreviewServiceChangeState({
      prNumber,
      accessToken: Redacted.make(syntheticToken),
      request: storage.request,
      generations: {},
      role,
      previousProps: propsOf(propsRole),
      nextProps: nextPropsOf(propsRole),
      ...options,
    });
    return yield* body(state);
  }).pipe(
    Effect.scoped,
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.runPromiseExit
  );
};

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

type Rows = ReadonlyMap<string, ResourceState>;

/** Reads every row, as Alchemy's plan does. */
const planRows = (state: StateService, read: ReadonlyArray<string> = ids) =>
  Effect.forEach(read, (id) => state.get(rowRequest(id)), {
    concurrency: "unbounded",
  }).pipe(
    Effect.map(
      (rows): Rows =>
        new Map(
          rows.flatMap((row) =>
            row && row.kind !== "action" ? [[row.logicalId, row] as const] : []
          )
        )
    )
  );

const rowOf = (rows: Rows, id: string) => {
  const row = rows.get(id);
  if (!row) throw new Error(`missing row ${id}`);
  return row;
};

const settled = (row: ResourceState) => {
  if (row.status !== "created" && row.status !== "updated") {
    throw new Error("expected a settled row");
  }
  return row;
};

/** Apply's `updating` commit for an ordinary update (Apply.ts 1065-1097). */
const markerOf = (
  row: ResourceState,
  props: PreviewServiceProps
): UpdatingReourceState => {
  const old = settled(row);
  return {
    status: "updating",
    namespace: undefined,
    fqn: old.fqn,
    logicalId: old.logicalId,
    instanceId: old.instanceId,
    resourceType: old.resourceType,
    props,
    attr: old.attr,
    providerVersion: old.providerVersion,
    bindings: old.bindings,
    downstream: old.downstream,
    old,
    adopting: undefined,
    removalPolicy: old.removalPolicy,
    providerMode: old.providerMode,
  };
};

/** Apply's `updated` commit once the provider returned `attr`. */
const updatedOf = (
  row: ResourceState,
  props: PreviewServiceProps,
  attr: PreviewServiceAttributes
): UpdatedResourceState => {
  const old = settled(row);
  return {
    status: "updated",
    namespace: undefined,
    fqn: old.fqn,
    logicalId: old.logicalId,
    instanceId: old.instanceId,
    resourceType: old.resourceType,
    props,
    attr,
    bindings: old.bindings,
    providerVersion: old.providerVersion,
    downstream: old.downstream,
    removalPolicy: old.removalPolicy,
    providerMode: old.providerMode,
  };
};

const set = (state: StateService, value: ResourceState) =>
  state.set({ ...rowRequest(value.logicalId), value });

const rowUploads = (calls: ReadonlyArray<SyntheticCall>, id: string) =>
  calls
    .filter(
      (call) =>
        call.method === "POST" &&
        call.url.searchParams.get("name") === rowKeyOf(id)
    )
    .map((call) => call.url.searchParams.get("ifGenerationMatch"));

const otherUploads = (calls: ReadonlyArray<SyntheticCall>, except: string) =>
  calls.filter(
    (call) =>
      call.method === "POST" &&
      call.url.searchParams.get("name") !== leaseKey &&
      call.url.searchParams.get("name") !== rowKeyOf(except)
  );

const rowDeletes = (calls: ReadonlyArray<SyntheticCall>) =>
  calls.filter(
    (call) =>
      call.method === "DELETE" &&
      !decodeURIComponent(call.url.pathname).endsWith("__lease__.json")
  );

const stored = (storage: SyntheticStorage, id: string) =>
  JSON.parse(storage.objects.get(rowKeyOf(id))?.text ?? "null");

/** Every request stays inside the PR's stage, authorized and conditional. */
const expectConfined = (calls: ReadonlyArray<SyntheticCall>) => {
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

/** Runs `body` after planning every row of the stage. */
const planned = <A>(
  body: (
    state: Store,
    rows: Rows,
    storage: SyntheticStorage
  ) => Effect.Effect<A, StateStoreError>,
  {
    role = "tasks-worker",
    storage = syntheticStorage(bucket),
    statuses = {},
  }: {
    readonly role?: PreviewRole;
    readonly storage?: SyntheticStorage;
    readonly statuses?: Readonly<Record<string, "created" | "updated">>;
  } = {}
) => {
  const receipt = seed(storage, statuses);
  return run(
    storage,
    (state) =>
      planRows(state).pipe(
        Effect.flatMap((rows) => body(state, rows, storage))
      ),
    { generations: receipt, role }
  ).then((exit) => ({ value: finished(exit), storage, receipt }));
};

const worker = previewServiceLogicalIds["tasks-worker"];
const workerNext = nextPropsOf("tasks-worker");
const workerAttr = attrOf("tasks-worker", workerNext.template.revision);

/** Writes the marker, proves it and confirms `attr`. */
const markAndConfirm = (
  state: Store,
  rows: Rows,
  attr: PreviewServiceAttributes = workerAttr
) =>
  Effect.gen(function* () {
    yield* set(state, markerOf(rowOf(rows, worker), workerNext));
    expect(yield* state.ownsChange()).toBe(true);
    expect(yield* state.confirmChange(attr)).toBe(true);
  });

/** After any refusal: nothing more is written or confirmed. */
const closedAfter = (state: Store, rows: Rows) =>
  Effect.gen(function* () {
    const write = yield* Effect.exit(
      set(state, markerOf(rowOf(rows, worker), workerNext))
    );
    return {
      write,
      owns: yield* Effect.exit(state.ownsChange()),
      confirm: yield* Effect.exit(state.confirmChange(workerAttr)),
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

describe("the stage the store accepts", () => {
  test("is exactly the drained foundation, the services and both worker invoker grants", () => {
    expect(ids).toHaveLength(21);
    expect(new Set(ids).size).toBe(21);
    expect(ids).toEqual(
      expect.arrayContaining([
        ...Object.values(previewServiceLogicalIds),
        previewServiceInvokerLogicalIds["tasks-worker"],
        previewServiceInvokerLogicalIds["scheduler-worker"],
      ])
    );
    expect(ids).not.toContain(previewServiceInvokerLogicalIds.api);
  });
});

describe("updating one service", () => {
  for (const role of roles) {
    for (const status of ["created", "updated"] as const) {
      test(`updates the ${role} from a ${status} row and confirms every row`, async () => {
        const id = previewServiceLogicalIds[role];
        const next = nextPropsOf(role);
        const attr = attrOf(role, next.template.revision);
        const { value, storage, receipt } = await planned(
          (state, rows, storage) =>
            Effect.gen(function* () {
              const listed = yield* state.list(stageRequest);
              const before = yield* state.ownsChange();
              const early = yield* state.confirmChange(attr);
              yield* set(state, markerOf(rowOf(rows, id), next));
              const marker = storage.objects.get(rowKeyOf(id))?.generation;
              const markerRow = stored(storage, id);
              const unconfirmed = state.confirmed();
              const owned = yield* state.ownsChange();
              const released = yield* state.confirmChange(attr);
              const stillOwned = yield* state.ownsChange();
              yield* set(state, updatedOf(rowOf(rows, id), next, attr));
              const after = yield* state.ownsChange();
              // Alchemy's garbage collection lists and reads again.
              const relisted = yield* state.list(stageRequest);
              const reread = yield* planRows(state, relisted);
              return {
                listed,
                before,
                early,
                marker,
                markerRow,
                unconfirmed,
                owned,
                released,
                stillOwned,
                after,
                reread: reread.get(id),
                confirmed: state.confirmed(),
              };
            }),
          { role, statuses: { [id]: status } }
        );
        expect([...value.listed].sort()).toEqual([...ids].sort());
        expect(value.before).toBe(false);
        expect(value.early).toBe(false);
        expect(value.unconfirmed).toBeUndefined();
        expect(value.owned).toBe(true);
        expect(value.released).toBe(true);
        expect(value.stillOwned).toBe(true);
        expect(value.after).toBe(false);
        const original = plain(rowValue(id, status));
        expect(value.markerRow).toEqual({
          ...original,
          status: "updating",
          props: plain(next),
          old: original,
        });
        const final = {
          ...original,
          status: "updated",
          props: plain(next),
          attr,
        };
        expect(stored(storage, id)).toEqual(final);
        expect(JSON.parse(JSON.stringify(value.reread ?? null))).toEqual(final);
        expect(Object.isFrozen(value.confirmed)).toBe(true);
        expect(value.confirmed).toEqual({
          ...receipt,
          [id]: storage.objects.get(rowKeyOf(id))?.generation ?? "",
        });
        expect(rowUploads(storage.calls, id)).toEqual([
          receipt[id] ?? "",
          value.marker ?? "",
        ]);
        expect(otherUploads(storage.calls, id)).toEqual([]);
        expect(rowDeletes(storage.calls)).toEqual([]);
        for (const other of ids.filter((other) => other !== id)) {
          expect(storage.objects.get(rowKeyOf(other))?.generation).toBe(
            receipt[other]
          );
        }
        expect(storage.objects.has(leaseKey)).toBe(false);
        expectConfined(storage.calls);
      });
    }
  }

  test("accepts sibling services that were updated before", async () => {
    const { value } = await planned(
      (state, rows) =>
        Effect.gen(function* () {
          yield* markAndConfirm(state, rows);
          yield* set(
            state,
            updatedOf(rowOf(rows, worker), workerNext, workerAttr)
          );
          return state.confirmed();
        }),
      {
        statuses: {
          [previewServiceLogicalIds.api]: "updated",
          [previewServiceLogicalIds["scheduler-worker"]]: "updated",
        },
      }
    );
    expect(value).toBeDefined();
  });

  test("leaves another PR's stage untouched", async () => {
    const storage = syntheticStorage(bucket);
    seed(storage, {}, 1879);
    const otherObjects = [...storage.objects].filter(([key]) =>
      key.startsWith(prefixOf(1879))
    );
    const { value } = await planned(
      (state, rows) =>
        Effect.gen(function* () {
          yield* markAndConfirm(state, rows);
          yield* set(
            state,
            updatedOf(rowOf(rows, worker), workerNext, workerAttr)
          );
          return state.confirmed();
        }),
      { storage }
    );
    expect(value).toBeDefined();
    expect(
      [...storage.objects].filter(([key]) => key.startsWith(prefixOf(1879)))
    ).toEqual(otherObjects);
    expectConfined(storage.calls);
  });
});

describe("before any request", () => {
  const apiProps = propsOf("api");
  const refused: ReadonlyArray<
    [
      string,
      (
        receipt: Record<string, string>
      ) => Partial<PreviewServiceChangeStateOptions>,
    ]
  > = [
    ["a PR number that is not positive", () => ({ prNumber: 0 })],
    ["a fractional PR number", () => ({ prNumber: 1.5 })],
    [
      "a token that is not redacted",
      () => ({ accessToken: JSON.parse(JSON.stringify(syntheticToken)) }),
    ],
    ["a missing transport", () => ({ request: JSON.parse("null") })],
    ["an unknown role", () => ({ role: untyped('"frontend"') })],
    ["an inherited role", () => ({ role: untyped('"toString"') })],
    ["unchanged props", () => ({ nextProps: propsOf("tasks-worker") })],
    [
      "new props at the same head",
      () => ({
        nextProps: propsOf("tasks-worker", targetFor({ imageFill: "c" })),
      }),
    ],
    [
      "a sibling's props",
      () => ({ previousProps: apiProps, nextProps: nextPropsOf("api") }),
    ],
    [
      "another PR's service",
      () => ({
        nextProps: propsOf(
          "tasks-worker",
          targetFor({ pr: 1879, headSha: headB })
        ),
      }),
    ],
    [
      "another location",
      () => ({ nextProps: { ...workerNext, location: "europe-west4" } }),
    ],
    [
      "a revision that is not the tag's",
      () => ({
        nextProps: {
          ...workerNext,
          template: { ...workerNext.template, revision: "other" },
        },
      }),
    ],
    [
      "traffic to two revisions",
      () => ({
        nextProps: {
          ...workerNext,
          traffic: [...workerNext.traffic, ...workerNext.traffic],
        },
      }),
    ],
    ["props that are not an object", () => ({ nextProps: JSON.parse("[]") })],
    ["no generations", () => ({ generations: JSON.parse("null") })],
    [
      "a missing generation",
      ({ [worker]: _, ...rest }) => ({ generations: rest }),
    ],
    [
      "the API's invocation grant",
      (receipt) => ({
        generations: {
          ...receipt,
          [previewServiceInvokerLogicalIds.api]: "53",
        },
      }),
    ],
    [
      "a generation that is not canonical",
      (receipt) => ({ generations: { ...receipt, [worker]: "01" } }),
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
});

describe("inputs are snapshots", () => {
  test("ignore every mutation after construction and confirmation", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage);
    const previousProps = structuredClone(propsOf("tasks-worker"));
    const nextProps = structuredClone(workerNext);
    const generations = { ...receipt };
    const attr = structuredClone(workerAttr);
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          previousProps.location = "europe-west4";
          nextProps.template.revision = "mutated";
          nextProps.labels = {};
          generations[worker] = "1";
          const rows = yield* planRows(state);
          yield* markAndConfirm(state, rows, attr);
          attr.uri = "https://mutated.run.app";
          yield* set(
            state,
            updatedOf(rowOf(rows, worker), workerNext, workerAttr)
          );
          const confirmed = state.confirmed();
          return {
            confirmed,
            mutation: Effect.try(() => {
              if (confirmed) Reflect.set(confirmed, worker, "1");
              return confirmed?.[worker];
            }),
          };
        }),
      { generations, previousProps, nextProps, role: "tasks-worker" }
    );
    const value = finished(exit);
    expect(value.confirmed?.[worker]).toBe(
      storage.objects.get(rowKeyOf(worker))?.generation
    );
    expect(stored(storage, worker).attr).toEqual(workerAttr);
    expect(stored(storage, worker).props).toEqual(plain(workerNext));
  });

  test("refuse a final row with the confirmed attr's later mutation", async () => {
    const attr = structuredClone(workerAttr);
    const { value, storage } = await planned((state, rows) =>
      Effect.gen(function* () {
        yield* markAndConfirm(state, rows, attr);
        attr.uri = "https://mutated.run.app";
        const write = yield* Effect.exit(
          set(state, updatedOf(rowOf(rows, worker), workerNext, attr))
        );
        return { write, confirmed: state.confirmed() };
      })
    );
    expect(failureOf(value.write).message).toBe(failures.scope);
    expect(value.confirmed).toBeUndefined();
    expect(stored(storage, worker).status).toBe("updating");
  });
});

describe("the marker write", () => {
  const variations: ReadonlyArray<
    [string, (marker: UpdatingReourceState) => ResourceState]
  > = [
    [
      "the previous props",
      (marker) => ({ ...marker, props: marker.old.props }),
    ],
    [
      "other props",
      (marker) => ({
        ...marker,
        props: propsOf(
          "tasks-worker",
          targetFor({ headSha: headB, imageFill: "c" })
        ),
      }),
    ],
    ["a changed attr", (marker) => ({ ...marker, attr: workerAttr })],
    ["a changed downstream", (marker) => ({ ...marker, downstream: [] })],
    [
      "changed bindings",
      (marker) => ({ ...marker, bindings: [{ sid: "Other", data: {} }] }),
    ],
    [
      "a changed removal policy",
      (marker) => ({ ...marker, removalPolicy: "retain" }),
    ],
    [
      "a changed provider version",
      (marker) => ({ ...marker, providerVersion: 1 }),
    ],
    [
      "a changed provider mode",
      (marker) => ({ ...marker, providerMode: "local" }),
    ],
    ["a changed instance", (marker) => ({ ...marker, instanceId: "other" })],
    ["an adoption", (marker) => ({ ...marker, adopting: true })],
    [
      "an old row that is not the receipt",
      (marker) => ({ ...marker, old: { ...marker.old, attr: workerAttr } }),
    ],
    ["no old row", ({ old: _, ...rest }) => untyped(JSON.stringify(rest))],
    [
      "the final row before the marker",
      () => updatedOf(rowValue(worker), workerNext, workerAttr),
    ],
  ];

  for (const [name, edit] of variations) {
    test(`refuse ${name} and close`, async () => {
      const { value, storage } = await planned((state, rows, storage) =>
        Effect.gen(function* () {
          const sent = storage.calls.length;
          const write = yield* Effect.exit(
            set(state, edit(markerOf(rowOf(rows, worker), workerNext)))
          );
          return {
            write,
            sent: storage.calls.length - sent,
            after: yield* closedAfter(state, rows),
          };
        })
      );
      expect(failureOf(value.write).message).toBe(failures.scope);
      expectClosed(value.after);
      expect(rowUploads(storage.calls, worker)).toEqual([]);
      expect(otherUploads(storage.calls, worker)).toEqual([]);
    });
  }

  const others: ReadonlyArray<[string, (rows: Rows) => ResourceState]> = [
    [
      "a sibling service at the same head",
      (rows) =>
        markerOf(
          rowOf(rows, previewServiceLogicalIds["scheduler-worker"]),
          nextPropsOf("scheduler-worker")
        ),
    ],
    [
      "the API service",
      (rows) =>
        markerOf(rowOf(rows, previewServiceLogicalIds.api), nextPropsOf("api")),
    ],
    [
      "a foundation row",
      (rows) => ({ ...rowOf(rows, foundationIds[0] ?? "") }),
    ],
    [
      "a worker invoker grant",
      (rows) => ({
        ...rowOf(rows, previewServiceInvokerLogicalIds["tasks-worker"]),
      }),
    ],
    [
      "a row outside the stage",
      () => rowValue(previewServiceInvokerLogicalIds.api),
    ],
  ];
  for (const [name, value] of others) {
    test(`refuse a write of ${name} and close`, async () => {
      const result = await planned((state, rows) =>
        Effect.gen(function* () {
          const write = yield* Effect.exit(set(state, value(rows)));
          return { write, after: yield* closedAfter(state, rows) };
        })
      );
      expect(failureOf(result.value.write).message).toBe(failures.scope);
      expectClosed(result.value.after);
      expect(
        result.storage.calls.filter(
          (call) =>
            call.method === "POST" &&
            call.url.searchParams.get("name") !== leaseKey
        )
      ).toEqual([]);
    });
  }

  test("refuse stack output and close", async () => {
    const { value } = await planned((state, rows) =>
      Effect.gen(function* () {
        const output = yield* Effect.exit(
          state.setOutput({ ...stageRequest, value: { ok: true } })
        );
        return { output, after: yield* closedAfter(state, rows) };
      })
    );
    expect(failureOf(value.output).message).toBe(failures.scope);
    expectClosed(value.after);
  });

  test("refuse the marker before every row was read", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage);
    const unread = foundationIds[foundationIds.length - 1] ?? "";
    const exit = await run(
      storage,
      (state) =>
        Effect.gen(function* () {
          const rows = yield* planRows(
            state,
            ids.filter((id) => id !== unread)
          );
          const write = yield* Effect.exit(
            set(state, markerOf(rowOf(rows, worker), workerNext))
          );
          return { write, confirmed: state.confirmed() };
        }),
      { generations: receipt }
    );
    const value = finished(exit);
    expect(failureOf(value.write).message).toBe(failures.scope);
    expect(rowUploads(storage.calls, worker)).toEqual([]);
  });

  test("refuse a second marker and close", async () => {
    const { value, storage, receipt } = await planned((state, rows) =>
      Effect.gen(function* () {
        yield* set(state, markerOf(rowOf(rows, worker), workerNext));
        const again = yield* Effect.exit(
          set(state, markerOf(rowOf(rows, worker), workerNext))
        );
        return { again, owns: yield* state.ownsChange() };
      })
    );
    expect(failureOf(value.again).message).toBe(failures.scope);
    expect(value.owns).toBe(false);
    expect(rowUploads(storage.calls, worker)).toEqual([receipt[worker] ?? ""]);
  });

  test("close on a failed upload and never retry it", async () => {
    const { value, storage } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        storage.intercept((call) =>
          call.method === "POST" &&
          call.url.searchParams.get("name") === rowKeyOf(worker)
            ? new Response("unavailable", { status: 503 })
            : undefined
        );
        const write = yield* Effect.exit(
          set(state, markerOf(rowOf(rows, worker), workerNext))
        );
        storage.intercept(undefined);
        return { write, after: yield* closedAfter(state, rows) };
      })
    );
    expect(failureOf(value.write).message).toBe(failures.unwritable);
    expect(rowUploads(storage.calls, worker)).toHaveLength(1);
    expectClosed(value.after);
  });

  test("close on an upload without a clear answer", async () => {
    const { value } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        storage.intercept((call) =>
          call.method === "POST" &&
          call.url.searchParams.get("name") === rowKeyOf(worker)
            ? new Response("{}", { status: 200 })
            : undefined
        );
        const write = yield* Effect.exit(
          set(state, markerOf(rowOf(rows, worker), workerNext))
        );
        storage.intercept(undefined);
        return { write, after: yield* closedAfter(state, rows) };
      })
    );
    expect(failureOf(value.write).message).toBe(failures.unwritable);
    expectClosed(value.after);
  });
});

describe("drift before the marker", () => {
  const drifts: ReadonlyArray<
    [string, (storage: SyntheticStorage) => void, ReadonlyArray<string>]
  > = [
    [
      "the service row moved",
      (storage) => {
        storage.put(
          rowKeyOf(worker),
          storage.objects.get(rowKeyOf(worker))?.text ?? ""
        );
      },
      [failures.changing],
    ],
    [
      "another row moved",
      (storage) => {
        const key = rowKeyOf(foundationIds[0] ?? "");
        storage.put(key, storage.objects.get(key)?.text ?? "");
      },
      [failures.changing],
    ],
    [
      "a row went missing",
      (storage) => {
        storage.objects.delete(
          rowKeyOf(serviceIds[serviceIds.length - 1] ?? "")
        );
      },
      [failures.changing],
    ],
    [
      "an extra row appeared",
      (storage) => {
        storage.put(
          rowKeyOf(previewServiceInvokerLogicalIds.api),
          JSON.stringify(rowValue(previewServiceInvokerLogicalIds.api))
        );
      },
      [failures.foreign],
    ],
    [
      "stack output appeared",
      (storage) => {
        storage.put(`${prefixOf()}__stack_output__.json`, "{}");
      },
      [failures.foreign],
    ],
  ];
  for (const [name, drift, messages] of drifts) {
    test(`close when ${name}, and still release the lease`, async () => {
      const { value, storage } = await planned((state, rows, storage) =>
        Effect.gen(function* () {
          drift(storage);
          const write = yield* Effect.exit(
            set(state, markerOf(rowOf(rows, worker), workerNext))
          );
          return { write, after: yield* closedAfter(state, rows) };
        })
      );
      expect(messages).toContain(failureOf(value.write).message);
      expectClosed(value.after);
      expect(otherUploads(storage.calls, worker)).toEqual([]);
      if (messages.includes(failures.changing)) {
        expect(rowUploads(storage.calls, worker)).toEqual([]);
        expect(storage.objects.has(leaseKey)).toBe(false);
      }
    });
  }

  test("close when another writer won the marker's generation", async () => {
    const { value, storage, receipt } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        let moved: string | undefined;
        storage.intercept((call) => {
          if (
            call.method === "POST" &&
            call.url.searchParams.get("name") === rowKeyOf(worker)
          ) {
            moved = storage.put(
              rowKeyOf(worker),
              storage.objects.get(rowKeyOf(worker))?.text ?? ""
            ).generation;
          }
          return undefined;
        });
        const write = yield* Effect.exit(
          set(state, markerOf(rowOf(rows, worker), workerNext))
        );
        storage.intercept(undefined);
        return { write, moved, after: yield* closedAfter(state, rows) };
      })
    );
    expect(failureOf(value.write).message).toBe(failures.conflict);
    expect(rowUploads(storage.calls, worker)).toEqual([receipt[worker] ?? ""]);
    expect(storage.objects.get(rowKeyOf(worker))?.generation).toBe(value.moved);
    expectClosed(value.after);
  });
});

describe("the ownership checks", () => {
  test("follow the call order", async () => {
    const { value, storage } = await planned((state, rows) =>
      Effect.gen(function* () {
        const ownsBefore = yield* state.ownsChange();
        yield* set(state, markerOf(rowOf(rows, worker), workerNext));
        const unproven = yield* state.confirmChange(workerAttr);
        const early = yield* Effect.exit(
          set(state, updatedOf(rowOf(rows, worker), workerNext, workerAttr))
        );
        return {
          ownsBefore,
          unproven,
          early,
          after: yield* closedAfter(state, rows),
        };
      })
    );
    expect(value.ownsBefore).toBe(false);
    expect(value.unproven).toBe(false);
    expect(failureOf(value.early).message).toBe(failures.scope);
    expectClosed(value.after);
    expect(rowUploads(storage.calls, worker)).toHaveLength(1);
  });

  test("allow a single confirmation", async () => {
    const { value, storage } = await planned((state, rows) =>
      Effect.gen(function* () {
        yield* markAndConfirm(state, rows);
        yield* state.ownsChange();
        const again = yield* Effect.exit(
          state.confirmChange({ ...workerAttr, uri: "https://other.run.app" })
        );
        const write = yield* Effect.exit(
          set(state, updatedOf(rowOf(rows, worker), workerNext, workerAttr))
        );
        return { again, write, confirmed: state.confirmed() };
      })
    );
    expect(failureOf(value.again).message).toBe(failures.scope);
    expect(failureOf(value.write).message).toBe(failures.closed);
    expect(value.confirmed).toBeUndefined();
    expect(stored(storage, worker).status).toBe("updating");
  });

  test("refuse an attr that is not an object", async () => {
    const { value } = await planned((state, rows) =>
      Effect.gen(function* () {
        yield* set(state, markerOf(rowOf(rows, worker), workerNext));
        yield* state.ownsChange();
        return yield* Effect.exit(state.confirmChange(untyped('"attr"')));
      })
    );
    expect(failureOf(value).message).toBe(failures.scope);
  });

  const finals: ReadonlyArray<[string, () => ResourceState]> = [
    [
      "another attr",
      () =>
        updatedOf(rowValue(worker), workerNext, {
          ...workerAttr,
          uri: "https://other.run.app",
        }),
    ],
    [
      "the previous props",
      () => updatedOf(rowValue(worker), propsOf("tasks-worker"), workerAttr),
    ],
    [
      "the marker's old row kept",
      () => ({
        ...updatedOf(rowValue(worker), workerNext, workerAttr),
        old: rowValue(worker),
      }),
    ],
    [
      "a changed downstream",
      () => ({
        ...updatedOf(rowValue(worker), workerNext, workerAttr),
        downstream: [],
      }),
    ],
    [
      "another status",
      () => ({
        ...updatedOf(rowValue(worker), workerNext, workerAttr),
        status: "created",
      }),
    ],
  ];
  for (const [name, final] of finals) {
    test(`refuse a final row with ${name}`, async () => {
      const { value, storage } = await planned((state, rows) =>
        Effect.gen(function* () {
          yield* markAndConfirm(state, rows);
          const write = yield* Effect.exit(set(state, final()));
          return { write, after: yield* closedAfter(state, rows) };
        })
      );
      expect(failureOf(value.write).message).toBe(failures.scope);
      expectClosed(value.after);
      expect(rowUploads(storage.calls, worker)).toHaveLength(1);
    });
  }

  test("close on a failed final upload and never retry it", async () => {
    const { value, storage } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        yield* markAndConfirm(state, rows);
        storage.intercept((call) =>
          call.method === "POST" &&
          call.url.searchParams.get("name") === rowKeyOf(worker)
            ? new Response("unavailable", { status: 503 })
            : undefined
        );
        const write = yield* Effect.exit(
          set(state, updatedOf(rowOf(rows, worker), workerNext, workerAttr))
        );
        storage.intercept(undefined);
        const again = yield* Effect.exit(
          set(state, updatedOf(rowOf(rows, worker), workerNext, workerAttr))
        );
        return { write, again, confirmed: state.confirmed() };
      })
    );
    expect(failureOf(value.write).message).toBe(failures.unwritable);
    expect(failureOf(value.again).message).toBe(failures.closed);
    expect(value.confirmed).toBeUndefined();
    expect(rowUploads(storage.calls, worker)).toHaveLength(2);
  });

  const outside: ReadonlyArray<[string, (storage: SyntheticStorage) => void]> =
    [
      [
        "the marker moved",
        (storage) => {
          storage.put(
            rowKeyOf(worker),
            storage.objects.get(rowKeyOf(worker))?.text ?? ""
          );
        },
      ],
      [
        "another row moved",
        (storage) => {
          const key = rowKeyOf(previewServiceLogicalIds.api);
          storage.put(key, storage.objects.get(key)?.text ?? "");
        },
      ],
    ];
  for (const [name, change] of outside) {
    test(`fail and close when ${name} after the marker`, async () => {
      const { value, storage } = await planned((state, rows, storage) =>
        Effect.gen(function* () {
          yield* set(state, markerOf(rowOf(rows, worker), workerNext));
          change(storage);
          const owns = yield* Effect.exit(state.ownsChange());
          return { owns, after: yield* closedAfter(state, rows) };
        })
      );
      expect(failureOf(value.owns).message).toBe(failures.changing);
      expectClosed(value.after);
      expect(rowUploads(storage.calls, worker)).toHaveLength(1);
      expect(storage.objects.has(leaseKey)).toBe(false);
    });

    test(`refuse the final write when ${name} after confirmation`, async () => {
      const { value, storage } = await planned((state, rows, storage) =>
        Effect.gen(function* () {
          yield* markAndConfirm(state, rows);
          change(storage);
          const write = yield* Effect.exit(
            set(state, updatedOf(rowOf(rows, worker), workerNext, workerAttr))
          );
          return { write, confirmed: state.confirmed() };
        })
      );
      expect(failureOf(value.write).message).toBe(failures.changing);
      expect(value.confirmed).toBeUndefined();
      expect(rowUploads(storage.calls, worker)).toHaveLength(1);
    });
  }
});

describe("the lease", () => {
  for (const token of ["other", "migrated:dynamodb"]) {
    test(`deny ownership and the final write once the lease is ${token}'s`, async () => {
      const { value, storage } = await planned((state, rows, storage) =>
        Effect.gen(function* () {
          yield* set(state, markerOf(rowOf(rows, worker), workerNext));
          storage.put(
            leaseKey,
            JSON.stringify({ token, expiresAt: Date.now() + 60_000 })
          );
          const owns = yield* state.ownsChange();
          const confirm = yield* state.confirmChange(workerAttr);
          const write = yield* Effect.exit(
            set(state, updatedOf(rowOf(rows, worker), workerNext, workerAttr))
          );
          return { owns, confirm, write, confirmed: state.confirmed() };
        })
      );
      expect(value.owns).toBe(false);
      expect(value.confirm).toBe(false);
      expect(Exit.isFailure(value.write)).toBe(true);
      expect(value.confirmed).toBeUndefined();
      expect(rowUploads(storage.calls, worker)).toHaveLength(1);
      // Never release a lease this store does not hold.
      expect(
        JSON.parse(storage.objects.get(leaseKey)?.text ?? "{}").token
      ).toBe(token);
    });

    test(`refuse the final write when the confirmed lease became ${token}'s`, async () => {
      const { value, storage } = await planned((state, rows, storage) =>
        Effect.gen(function* () {
          yield* markAndConfirm(state, rows);
          storage.put(
            leaseKey,
            JSON.stringify({ token, expiresAt: Date.now() + 60_000 })
          );
          return yield* Effect.exit(
            set(state, updatedOf(rowOf(rows, worker), workerNext, workerAttr))
          );
        })
      );
      expect(Exit.isFailure(value)).toBe(true);
      expect(rowUploads(storage.calls, worker)).toHaveLength(1);
    });
  }

  test("refuse a stage another deploy migrated before the store started", async () => {
    const storage = syntheticStorage(bucket);
    const receipt = seed(storage);
    storage.put(
      leaseKey,
      JSON.stringify({
        token: "migrated:dynamodb",
        expiresAt: Date.now() + 60_000,
      })
    );
    const exit = await run(storage, (state) => planRows(state), {
      generations: receipt,
    });
    expect(Exit.isFailure(exit)).toBe(true);
    expect(rowUploads(storage.calls, worker)).toEqual([]);
    expect(storage.objects.has(leaseKey)).toBe(true);
  });

  for (const method of ["ownsChange", "confirmChange"] as const) {
    for (const outcome of renewalOutcomes) {
      test(`${method} during lease renewal waits for the result (${outcome})`, async () => {
        const storage = syntheticStorage(bucket);
        const receipt = seed(storage);
        const exit = await run(
          storage,
          (state) =>
            Effect.gen(function* () {
              const rows = yield* planRows(state);
              yield* set(state, markerOf(rowOf(rows, worker), workerNext));
              if (method === "confirmChange")
                expect(yield* state.ownsChange()).toBe(true);
              const check =
                method === "ownsChange"
                  ? state.ownsChange()
                  : state.confirmChange(workerAttr);
              const confirmed = yield* checkDuringRenewal(
                storage,
                leaseKey,
                outcome,
                check
              );
              if (method === "ownsChange" && confirmed)
                expect(yield* state.confirmChange(workerAttr)).toBe(true);
              const saved = yield* Effect.exit(
                set(
                  state,
                  updatedOf(rowOf(rows, worker), workerNext, workerAttr)
                )
              );
              return {
                saved: Exit.isSuccess(saved),
                confirmed: state.confirmed() !== undefined,
              };
            }).pipe(Effect.provide(TestClock.layer())),
          { generations: receipt }
        );
        const expected = outcome === "renewed";
        expect(finished(exit)).toEqual({
          saved: expected,
          confirmed: expected,
        });
        expect(rowUploads(storage.calls, worker)).toHaveLength(
          expected ? 2 : 1
        );
      });
    }
  }

  test("deny ownership and the final write after the lease expired", async () => {
    const { value, storage } = await planned((state, rows) =>
      Effect.gen(function* () {
        yield* markAndConfirm(state, rows);
        // The renewal loop remains on its original clock.
        return yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.now() + 120_000);
          const owns = yield* Effect.exit(state.ownsChange());
          const write = yield* Effect.exit(
            set(state, updatedOf(rowOf(rows, worker), workerNext, workerAttr))
          );
          return { owns, write };
        }).pipe(Effect.provide(TestClock.layer()));
      })
    );
    expect(value.owns).not.toEqual(Exit.succeed(true));
    expect(Exit.isFailure(value.write)).toBe(true);
    expect(rowUploads(storage.calls, worker)).toHaveLength(1);
  });

  test("pin nothing when the lease vanished between proof and confirmation", async () => {
    const { value, storage } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        yield* set(state, markerOf(rowOf(rows, worker), workerNext));
        const owned = yield* state.ownsChange();
        storage.objects.delete(leaseKey);
        const confirm = yield* state.confirmChange(workerAttr);
        const again = yield* Effect.exit(state.confirmChange(workerAttr));
        return { owned, confirm, again, confirmed: state.confirmed() };
      })
    );
    expect(value.owned).toBe(true);
    expect(value.confirm).toBe(false);
    expect(value.again).toEqual(Exit.succeed(false));
    expect(value.confirmed).toBeUndefined();
    expect(rowUploads(storage.calls, worker)).toHaveLength(1);
  });

  test("deny ownership after the lease was deleted", async () => {
    const { value } = await planned((state, rows, storage) =>
      Effect.gen(function* () {
        yield* set(state, markerOf(rowOf(rows, worker), workerNext));
        storage.objects.delete(leaseKey);
        return {
          owns: yield* state.ownsChange(),
          confirm: yield* state.confirmChange(workerAttr),
        };
      })
    );
    expect(value).toEqual({ owns: false, confirm: false });
  });
});

describe("row reads", () => {
  const interrupted: ReadonlyArray<
    [string, string, (row: ResourceState) => object]
  > = [
    [
      "an interrupted update of the service",
      worker,
      (row) => markerOf(row, workerNext),
    ],
    [
      "a service at other props",
      worker,
      (row) => ({ ...row, props: nextPropsOf("tasks-worker") }),
    ],
    [
      "a creating service",
      previewServiceLogicalIds.api,
      ({ attr: _, ...row }) => ({ ...row, status: "creating" }),
    ],
    [
      "an updated foundation row",
      foundationIds[0] ?? "",
      (row) => ({ ...row, status: "updated" }),
    ],
    [
      "a deleting worker invoker grant",
      previewServiceInvokerLogicalIds["scheduler-worker"],
      (row) => ({ ...row, status: "deleting" }),
    ],
    [
      "a settled row with an old marker",
      foundationIds[1] ?? "",
      (row) => ({ ...row, old: row }),
    ],
    [
      "a row under another FQN",
      foundationIds[2] ?? "",
      (row) => ({ ...row, fqn: "PreviewEnvironmentOther" }),
    ],
  ];
  for (const [name, id, edit] of interrupted) {
    test(`fail and close for ${name}`, async () => {
      const storage = syntheticStorage(bucket);
      const receipt = seed(storage);
      const object = storage.objects.get(rowKeyOf(id));
      if (!object) throw new Error("missing row");
      object.text = JSON.stringify(edit(JSON.parse(object.text)));
      const exit = await run(
        storage,
        (state) =>
          Effect.gen(function* () {
            const read = yield* Effect.exit(state.get(rowRequest(id)));
            const rows = yield* planRows(
              state,
              ids.filter((other) => other !== id)
            );
            const write = yield* Effect.exit(
              set(
                state,
                markerOf(rows.get(worker) ?? rowValue(worker), workerNext)
              )
            );
            return { read, write, confirmed: state.confirmed() };
          }),
        { generations: receipt }
      );
      const value = finished(exit);
      expect(failureOf(value.read).message).toBe(failures.malformed);
      expect(failureOf(value.write).message).toBe(failures.closed);
      expect(value.confirmed).toBeUndefined();
      expect(rowUploads(storage.calls, worker)).toEqual([]);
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
          [worker]: String(Number(receipt[worker]) - 1),
        },
      }
    );
    const value = finished(exit);
    expect(failureOf(value.read).message).toBe(failures.changing);
    expect(value.confirmed).toBeUndefined();
  });
});

describe("deletes", () => {
  test("refuse every row delete and stage-wide delete", async () => {
    const { value, storage } = await planned((state, rows) =>
      Effect.gen(function* () {
        yield* markAndConfirm(state, rows);
        const row = yield* Effect.exit(state.delete(rowRequest(worker)));
        const stage = yield* Effect.exit(state.deleteStack(stageRequest));
        return { row, stage, confirmed: state.confirmed() };
      })
    );
    expect(failureOf(value.row).message).toBe(failures.scope);
    expect(Exit.isFailure(value.stage)).toBe(true);
    expect(value.confirmed).toBeUndefined();
    expect(rowDeletes(storage.calls)).toEqual([]);
  });
});
