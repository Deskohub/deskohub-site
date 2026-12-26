import { describe, expect, test } from "bun:test";
import {
  previewFoundationLogicalIds as ids,
  previewAccountLogicalIds,
  previewEnvironmentResources,
  previewEnvironmentState,
  previewFoundationSecrets,
  previewQueueInvokerGrantLogicalIds,
  previewQueueLogicalIds,
  previewRegistryLogicalId,
  previewRegistryStack,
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
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import {
  type FirstCreateChecks,
  makeFirstCreateState,
} from "./preview-first-create-state";
import {
  previewFoundationStateFailures as failures,
  makePreviewFoundationState,
  type PreviewFoundationStateOptions,
} from "./preview-foundation-state";
import {
  checkDuringRenewal,
  storageGate as gate,
  isStageListing as isListing,
  renewalOutcomes,
} from "./preview-lease-renewal.test-utils";
import {
  json,
  type SyntheticCall,
  type SyntheticStorage,
  syntheticStorage,
  syntheticToken,
} from "./preview-registry-state.test-utils";

const prNumber = 4242;
const bucket = previewEnvironmentState.bucket;
const stack = previewEnvironmentState.stack;
const [first = "", second = ""] = ids;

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

const rowValue = (
  logicalId: string,
  status: "creating" | "created",
  note = "first"
): ResourceState => {
  const base: Omit<CreatingResourceState, "status"> = {
    kind: "resource",
    resourceType: "Synthetic.Foundation",
    namespace: undefined,
    fqn: logicalId,
    logicalId,
    instanceId: "synthetic-instance",
    providerVersion: 0,
    downstream: [],
    bindings: [],
    props: { note },
  };
  return status === "creating"
    ? { ...base, status }
    : { ...base, status, attr: { note } };
};

const rowText = (logicalId: string, status = "created") =>
  JSON.stringify({ ...rowValue(logicalId, "created", "outside"), status });

type Store = StateService & FirstCreateChecks;

const setRow = (
  state: StateService,
  logicalId: string,
  status: "creating" | "created",
  note?: string
) =>
  state.set({
    ...rowRequest(logicalId),
    value: rowValue(logicalId, status, note),
  });

const setAll = (state: StateService, status: "creating" | "created") =>
  Effect.forEach(ids, (id) => setRow(state, id, status), {
    concurrency: "unbounded",
    discard: true,
  });

const run = <A>(
  storage: SyntheticStorage,
  body: (state: Store) => Effect.Effect<A, StateStoreError>,
  options: Partial<PreviewFoundationStateOptions> = {}
) =>
  Effect.gen(function* () {
    const state = yield* makePreviewFoundationState({
      prNumber,
      accessToken: Redacted.make(syntheticToken),
      request: storage.request,
      ...options,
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

const isRowUpload = (logicalId: string) => (call: SyntheticCall) =>
  call.method === "POST" &&
  call.url.searchParams.get("name") === rowKeyOf(logicalId);
const rowUploads = (calls: ReadonlyArray<SyntheticCall>) =>
  calls.filter(
    (call) =>
      call.method === "POST" && call.url.searchParams.get("name") !== leaseKey
  );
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
    expect(init.signal).toBeInstanceOf(AbortSignal);
    if (method === "GET" && url.pathname === objectPath) {
      expect(url.searchParams.get("prefix")).toBe(prefixOf());
      expect(url.searchParams.get("maxResults")).toBe(String(ids.length + 2));
      expect(url.searchParams.has("delimiter")).toBe(false);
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

describe("the foundation", () => {
  test("covers the accounts, queues, database and settings secrets and invoker grants", () => {
    expect(Object.isFrozen(ids)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(
      [
        ...Object.values(previewAccountLogicalIds),
        ...Object.values(previewQueueLogicalIds),
        ...Object.values(previewFoundationSecrets).flatMap(
          ({ secret, accessors }) => [secret, ...Object.values(accessors)]
        ),
        previewQueueInvokerGrantLogicalIds.tokenCreator,
        ...Object.values(previewQueueInvokerGrantLogicalIds.actAs),
      ].sort()
    );
  });
});

describe("a first deploy", () => {
  test("creates every row concurrently, confirms them and releases the lease", async () => {
    const storage = syntheticStorage(bucket);
    const exit = await run(storage, (state) =>
      Effect.gen(function* () {
        const before = yield* state.list(stageRequest());
        yield* setAll(state, "creating");
        const pending = yield* Effect.forEach(ids, (id) =>
          state.ownsPending(id)
        );
        const early = state.confirmed();
        yield* setAll(state, "created");
        const confirmed = state.confirmed();
        const after = yield* state.list(stageRequest());
        const settled = yield* Effect.forEach(ids, (id) =>
          state.ownsPending(id)
        );
        return { before, pending, early, confirmed, after, settled };
      })
    );
    const value = finished(exit);
    expect(value.before).toEqual([]);
    expect(value.pending.every(Boolean)).toBe(true);
    expect(value.early).toBeUndefined();
    expect(value.settled.some(Boolean)).toBe(false);
    expect([...value.after].sort()).toEqual([...ids].sort());
    expect(Object.isFrozen(value.confirmed)).toBe(true);
    expect(value.confirmed).toEqual(
      Object.fromEntries(
        ids.map((id) => [
          id,
          storage.objects.get(rowKeyOf(id))?.generation ?? "",
        ])
      )
    );
    expect([...storage.objects.keys()].sort()).toEqual(
      ids.map((id) => rowKeyOf(id)).sort()
    );
    for (const id of ids) {
      const uploads = storage.calls.filter(isRowUpload(id));
      expect(
        uploads.map((call) => call.url.searchParams.get("ifGenerationMatch"))
      ).toEqual(["0", expect.stringMatching(/^[1-9][0-9]*$/)]);
    }
    expect(
      storage.calls.filter((call) => call.method === "DELETE")
    ).toHaveLength(1);
    expectConfined(storage.calls);
  });

  test("lets writes of distinct rows overlap", async () => {
    const storage = syntheticStorage(bucket);
    const both = gate();
    let arrived = 0;
    storage.intercept(async (call) => {
      if (isRowUpload(first)(call) || isRowUpload(second)(call)) {
        arrived += 1;
        if (arrived === 2) both.open();
        await both.opened;
      }
      return undefined;
    });
    const exit = await run(storage, (state) =>
      Effect.gen(function* () {
        yield* Effect.all(
          [setRow(state, first, "creating"), setRow(state, second, "creating")],
          { concurrency: "unbounded" }
        );
        return {
          first: yield* state.ownsPending(first),
          second: yield* state.ownsPending(second),
        };
      })
    );
    expect(finished(exit)).toEqual({ first: true, second: true });
  });

  test("keeps the stage of each PR apart", async () => {
    const storage = syntheticStorage(bucket);
    const exit = await run(storage, (state) => state.get(rowRequest(first, 7)));
    expect(failureOf(exit).message).toBe(failures.scope);
    expect(
      storage.calls.some((call) => call.url.href.includes(stageOf(7)))
    ).toBe(false);
    expectConfined(storage.calls);
  });
});

describe("ownsPending", () => {
  test("refuses an ID outside the foundation before any request", async () => {
    for (const id of [
      previewRegistryLogicalId,
      "PreviewEnvironmentApi",
      `${first}.json`,
      "",
    ]) {
      const storage = syntheticStorage(bucket);
      const exit = await run(storage, (state) => state.ownsPending(id));
      expect(failureOf(exit).message).toBe(failures.scope);
      expect(storage.calls).toHaveLength(0);
    }
  });

  for (const outcome of renewalOutcomes) {
    test(`lease renewal waits for the result (${outcome})`, async () => {
      const storage = syntheticStorage(bucket);
      const exit = await run(storage, (state) =>
        Effect.gen(function* () {
          yield* setRow(state, first, "creating");
          return yield* checkDuringRenewal(
            storage,
            leaseKey,
            outcome,
            state.ownsPending(first)
          );
        }).pipe(Effect.provide(TestClock.layer()))
      );
      expect(finished(exit)).toBe(outcome === "renewed");
    });
  }

  test("the same lease generation no longer suffices when its deadline passes", async () => {
    const storage = syntheticStorage(bucket);
    const exit = await run(storage, (state) =>
      Effect.gen(function* () {
        yield* setRow(state, first, "creating");
        expect(yield* state.ownsPending(first)).toBe(true);
        // Advance only this check, leaving the renewal fiber on its own
        // clock. The lease generation and pending row remain identical.
        return yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.now() + 120_000);
          return yield* state.ownsPending(first);
        }).pipe(Effect.provide(TestClock.layer()));
      })
    );
    expect(finished(exit)).toBe(false);
  });

  test("is false for a row this store has not written", async () => {
    const storage = syntheticStorage(bucket);
    const exit = await run(storage, (state) =>
      Effect.gen(function* () {
        yield* setRow(state, first, "creating");
        return yield* state.ownsPending(second);
      })
    );
    expect(finished(exit)).toBe(false);
  });

  const moved: ReadonlyArray<[string, (storage: SyntheticStorage) => void]> = [
    [
      "the row moved",
      (storage) => storage.put(rowKeyOf(first), rowText(first, "creating")),
    ],
    [
      "another written row moved",
      (storage) => storage.put(rowKeyOf(second), rowText(second, "creating")),
    ],
    [
      "an unwritten row appeared",
      (storage) => storage.put(rowKeyOf(ids[2] ?? ""), rowText(ids[2] ?? "")),
    ],
    [
      "another written row vanished",
      (storage) => storage.objects.delete(rowKeyOf(second)),
    ],
    [
      "the lease moved",
      (storage) =>
        storage.put(
          leaseKey,
          JSON.stringify({ token: "other", expiresAt: Date.now() + 60_000 })
        ),
    ],
    ["the lease vanished", (storage) => storage.objects.delete(leaseKey)],
  ];

  for (const [name, change] of moved) {
    test(`is false when ${name}`, async () => {
      const storage = syntheticStorage(bucket);
      const exit = await run(storage, (state) =>
        Effect.gen(function* () {
          yield* setRow(state, first, "creating");
          yield* setRow(state, second, "creating");
          const held = yield* state.ownsPending(first);
          yield* Effect.sync(() => change(storage));
          return { held, after: yield* state.ownsPending(first) };
        })
      );
      expect(finished(exit)).toEqual({ held: true, after: false });
    });
  }

  test("fails when a foreign object enters the stage", async () => {
    const storage = syntheticStorage(bucket);
    const exit = await run(storage, (state) =>
      Effect.gen(function* () {
        yield* setRow(state, first, "creating");
        yield* Effect.sync(() =>
          storage.put(`${prefixOf()}PreviewEnvironmentApi.json`, "{}")
        );
        return yield* state.ownsPending(first);
      })
    );
    expect(failureOf(exit).message).toBe(failures.foreign);
  });

  for (const conflict of [false, true]) {
    test(`check all generations only after a concurrent upload ${conflict ? "loses its precondition" : "is confirmed"}`, async () => {
      const storage = syntheticStorage(bucket);
      const arrived = gate();
      const released = gate();
      storage.intercept(async (call) => {
        if (isRowUpload(second)(call)) {
          if (conflict) storage.put(rowKeyOf(second), rowText(second));
          arrived.open();
          await released.opened;
        }
        return undefined;
      });
      const exit = await run(storage, (state) =>
        Effect.gen(function* () {
          yield* setRow(state, first, "creating");
          const pending = yield* Effect.forkChild(
            Effect.exit(setRow(state, second, "creating"))
          );
          yield* Effect.promise(() => arrived.opened);
          const own = yield* state.ownsPending(second);
          const listed = storage.calls.filter(isListing).length;
          const check = yield* Effect.forkChild(state.ownsPending(first), {
            startImmediately: true,
          });
          const early = storage.calls.filter(isListing).length > listed;
          released.open();
          const write = yield* Fiber.join(pending);
          const other = yield* Fiber.join(check);
          return {
            own,
            early,
            other,
            succeeded: Exit.isSuccess(write),
            after: yield* state.ownsPending(second),
          };
        })
      );
      expect(finished(exit)).toEqual({
        own: false,
        early: false,
        other: !conflict,
        succeeded: !conflict,
        after: !conflict,
      });
    });
  }

  test("is false once the store has closed", async () => {
    const storage = syntheticStorage(bucket);
    storage.put(rowKeyOf(second), rowText(second));
    const exit = await run(storage, (state) =>
      Effect.gen(function* () {
        yield* setRow(state, first, "creating");
        yield* Effect.exit(setRow(state, second, "creating"));
        return yield* state.ownsPending(first);
      })
    );
    expect(finished(exit)).toBe(false);
  });
});

describe("ownsStage", () => {
  const stageSpec = {
    id: "gcs-preview-foundation",
    userAgent: "Deskohub-Workspace-Preview-Foundation-State",
    failures,
    stack,
    logicalIds: ids,
  } as const;

  const runStage = <A>(
    storage: SyntheticStorage,
    body: (
      state: Store & {
        readonly ownsStage: Effect.Effect<boolean, StateStoreError>;
      }
    ) => Effect.Effect<A, StateStoreError>
  ) =>
    Effect.gen(function* () {
      const state = yield* makeFirstCreateState(stageSpec, {
        prNumber,
        accessToken: Redacted.make(syntheticToken),
        request: storage.request,
      });
      return yield* body(state);
    }).pipe(
      Effect.scoped,
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.runPromiseExit
    );

  for (const outcome of renewalOutcomes) {
    test(`lease renewal waits for the result (${outcome})`, async () => {
      const storage = syntheticStorage(bucket);
      const exit = await runStage(storage, (state) =>
        Effect.gen(function* () {
          yield* setRow(state, first, "creating");
          return yield* checkDuringRenewal(
            storage,
            leaseKey,
            outcome,
            state.ownsStage
          );
        }).pipe(Effect.provide(TestClock.layer()))
      );
      expect(finished(exit)).toBe(outcome === "renewed");
    });
  }

  test("refuses early without waiting while a row write is in flight", async () => {
    const storage = syntheticStorage(bucket);
    const arrived = gate();
    const released = gate();
    storage.intercept(async (call) => {
      if (isRowUpload(second)(call)) {
        arrived.open();
        await released.opened;
      }
      return undefined;
    });
    const exit = await runStage(storage, (state) =>
      Effect.gen(function* () {
        yield* setRow(state, first, "creating");
        const pending = yield* Effect.forkChild(
          setRow(state, second, "creating")
        );
        yield* Effect.promise(() => arrived.opened);
        const listed = storage.calls.filter(isListing).length;
        const during = yield* state.ownsStage;
        const listedDuring = storage.calls.filter(isListing).length > listed;
        released.open();
        yield* Fiber.join(pending);
        return { during, listedDuring, after: yield* state.ownsStage };
      })
    );
    expect(finished(exit)).toEqual({
      during: false,
      listedDuring: false,
      after: true,
    });
  });
});

describe("row writes", () => {
  test("never replace a preexisting row and close every other row", async () => {
    const storage = syntheticStorage(bucket);
    const original = storage.put(rowKeyOf(second), rowText(second));
    const exit = await run(storage, (state) =>
      Effect.gen(function* () {
        yield* setRow(state, first, "creating");
        const conflict = yield* Effect.exit(setRow(state, second, "creating"));
        const other = yield* Effect.exit(setRow(state, first, "created"));
        return { conflict, other, confirmed: state.confirmed() };
      })
    );
    const value = finished(exit);
    expect(failureOf(value.conflict).message).toBe(failures.conflict);
    expect(failureOf(value.other).message).toBe(failures.closed);
    expect(value.confirmed).toBeUndefined();
    expect(storage.objects.get(rowKeyOf(second))).toEqual(original);
    expect(storage.calls.filter(isRowUpload(first))).toHaveLength(1);
  });

  const uncertain: ReadonlyArray<[string, () => Response | Promise<Response>]> =
    [
      [
        "a transport failure",
        () => Promise.reject(new Error(`boom ${syntheticToken}`)),
      ],
      ["a server error", () => new Response("unavailable", { status: 503 })],
      ["a refusal", () => new Response("{}", { status: 403 })],
      [
        "metadata for another row",
        () => Response.json({ bucket, name: rowKeyOf(first), generation: "9" }),
      ],
    ];

  for (const [name, answer] of uncertain) {
    test(`close after ${name}, without retrying`, async () => {
      const storage = syntheticStorage(bucket);
      storage.intercept((call) =>
        isRowUpload(second)(call) ? answer() : undefined
      );
      const exit = await run(storage, (state) =>
        Effect.gen(function* () {
          yield* setAll(state, "creating").pipe(Effect.exit);
          storage.intercept(undefined);
          const again = yield* Effect.exit(setRow(state, second, "creating"));
          const other = yield* Effect.exit(setRow(state, first, "created"));
          return { again, other, confirmed: state.confirmed() };
        })
      );
      const value = finished(exit);
      expect(failureOf(value.again).message).toBe(failures.closed);
      expect(failureOf(value.other).message).toBe(failures.closed);
      expect(value.confirmed).toBeUndefined();
      expect(storage.calls.filter(isRowUpload(second))).toHaveLength(1);
      expect(storage.objects.has(rowKeyOf(second))).toBe(false);
    });
  }

  test("close when two writes of one row overlap", async () => {
    const storage = syntheticStorage(bucket);
    const arrived = gate();
    const released = gate();
    storage.intercept(async (call) => {
      if (isRowUpload(first)(call)) {
        arrived.open();
        await released.opened;
      }
      return undefined;
    });
    const exit = await run(storage, (state) =>
      Effect.gen(function* () {
        const pending = yield* Effect.forkChild(
          setRow(state, first, "creating")
        );
        yield* Effect.promise(() => arrived.opened);
        const overlapping = yield* Effect.exit(setRow(state, first, "created"));
        released.open();
        const original = yield* Effect.exit(Fiber.join(pending));
        const other = yield* Effect.exit(setRow(state, second, "creating"));
        return {
          original,
          overlapping,
          other,
          owns: yield* state.ownsPending(first),
        };
      })
    );
    const value = finished(exit);
    expect(Exit.isSuccess(value.original)).toBe(true);
    expect(failureOf(value.overlapping).message).toBe(failures.closed);
    expect(failureOf(value.other).message).toBe(failures.closed);
    expect(value.owns).toBe(false);
    expect(rowUploads(storage.calls)).toHaveLength(1);
  });

  test("refuse a row body for another resource and close", async () => {
    const storage = syntheticStorage(bucket);
    const exit = await run(storage, (state) =>
      Effect.gen(function* () {
        const foreign = yield* Effect.exit(
          state.set({
            ...rowRequest(first),
            value: { ...rowValue(first, "creating"), logicalId: second },
          })
        );
        const after = yield* Effect.exit(setRow(state, second, "creating"));
        return { foreign, after };
      })
    );
    const value = finished(exit);
    expect(failureOf(value.foreign).message).toBe(failures.scope);
    expect(failureOf(value.after).message).toBe(failures.closed);
    expect(rowUploads(storage.calls)).toHaveLength(0);
  });

  test("refuse a resource outside the foundation and close", async () => {
    const storage = syntheticStorage(bucket);
    const exit = await run(storage, (state) =>
      Effect.gen(function* () {
        const foreign = yield* Effect.exit(
          state.set({
            ...rowRequest("PreviewEnvironmentApi"),
            value: rowValue("PreviewEnvironmentApi", "creating"),
          })
        );
        const after = yield* Effect.exit(setRow(state, first, "creating"));
        return { foreign, after };
      })
    );
    const value = finished(exit);
    expect(failureOf(value.foreign).message).toBe(failures.scope);
    expect(failureOf(value.after).message).toBe(failures.closed);
    expect(rowUploads(storage.calls)).toHaveLength(0);
    expectConfined(storage.calls);
  });
});

describe("confirmed", () => {
  test("waits for every foundation row", async () => {
    const storage = syntheticStorage(bucket);
    const exit = await run(storage, (state) =>
      Effect.gen(function* () {
        yield* Effect.forEach(ids.slice(1), (id) =>
          setRow(state, id, "created")
        );
        const partial = state.confirmed();
        yield* setRow(state, first, "creating");
        const creating = state.confirmed();
        yield* setRow(state, first, "created");
        return { partial, creating, all: state.confirmed() };
      })
    );
    const value = finished(exit);
    expect(value.partial).toBeUndefined();
    expect(value.creating).toBeUndefined();
    expect(Object.keys(value.all ?? {}).sort()).toEqual([...ids].sort());
  });
});

describe("the stage", () => {
  const foreignKeys = [
    `${prefixOf()}__stack_output__.json`,
    `${prefixOf()}PreviewEnvironmentApi.json`,
    `${prefixOf()}nested/${first}.json`,
    prefixOf(),
  ];

  for (const key of foreignKeys) {
    test(`refuses a stage holding ${key.slice(prefixOf().length) || "its folder key"}`, async () => {
      const storage = syntheticStorage(bucket);
      storage.put(key, "{}");
      const exit = await run(storage, (state) => state.list(stageRequest()));
      expect(failureOf(exit).message).toBe(failures.foreign);
      expect(storage.objects.has(key)).toBe(true);
      expect(rowUploads(storage.calls)).toHaveLength(0);
      expectConfined(storage.calls);
    });
  }

  test("refuses a listing beyond its rows and lease", async () => {
    const storage = syntheticStorage(bucket);
    for (const id of ids) storage.put(rowKeyOf(id), rowText(id));
    storage.put(`${prefixOf()}${"~"}extra.json`, "{}");
    const exit = await run(storage, (state) => state.list(stageRequest()));
    expect(failureOf(exit).message).toBe(failures.foreign);
    expectConfined(storage.calls);
  });

  test("lists every row and the lease in one page", async () => {
    const storage = syntheticStorage(bucket);
    for (const id of ids) storage.put(rowKeyOf(id), rowText(id));
    const exit = await run(storage, (state) => state.list(stageRequest()));
    expect([...finished(exit)].sort()).toEqual([...ids].sort());
    expectConfined(storage.calls);
  });

  const item = (generation = "5") => ({ name: rowKeyOf(first), generation });
  const badListings: ReadonlyArray<[string, () => Response]> = [
    [
      "a continued listing",
      () => json(200, { items: [item()], nextPageToken: "next" }),
    ],
    ["a duplicate item", () => json(200, { items: [item("5"), item("6")] })],
    [
      "an item with extra fields",
      () => json(200, { items: [{ ...item(), size: "1" }] }),
    ],
    ["a non-JSON listing", () => new Response("not json")],
  ];

  for (const [name, answer] of badListings) {
    test(`reads ${name} as unreadable`, async () => {
      const storage = syntheticStorage(bucket);
      storage.intercept((call) => (isListing(call) ? answer() : undefined));
      const exit = await run(storage, (state) => state.list(stageRequest()));
      expect(failureOf(exit).message).toBe(failures.unreadable);
    });
  }

  test("refuses a row stored under another row's key", async () => {
    const storage = syntheticStorage(bucket);
    storage.put(rowKeyOf(first), rowText(second));
    const exit = await run(storage, (state) => state.get(rowRequest(first)));
    expect(failureOf(exit).message).toBe(failures.malformed);
  });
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
    ["row deletes", (state) => state.delete(rowRequest(first))],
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
      "another stack's foundation row",
      (state) =>
        state.set({
          ...rowRequest(first),
          stack: previewRegistryStack,
          value: rowValue(first, "creating"),
        }),
    ],
  ];

  for (const [name, operation] of refused) {
    test(`refuses ${name}`, async () => {
      const storage = syntheticStorage(bucket);
      const row = storage.put(rowKeyOf(first), rowText(first));
      const exit = await run(storage, operation);
      expect(failureOf(exit).message).toBe(failures.scope);
      expect(storage.objects.get(rowKeyOf(first))).toEqual(row);
      expect(rowUploads(storage.calls)).toHaveLength(0);
      expectConfined(storage.calls);
    });
  }

  test("keeps provider answers and credentials out of its errors", async () => {
    const marker = "provider-secret-marker";
    const storage = syntheticStorage(bucket);
    storage.intercept(
      () =>
        new Response(
          JSON.stringify({ error: { message: `${marker} ${syntheticToken}` } }),
          { status: 403 }
        )
    );
    const error = failureOf(
      await run(storage, (state) => state.list(stageRequest()))
    );
    expect(Object.values(failures)).toContain(error.message);
    expect(JSON.stringify(error)).not.toContain(marker);
    expect(JSON.stringify(error)).not.toContain(syntheticToken);
  });

  const invalidOptions: ReadonlyArray<
    [string, Partial<PreviewFoundationStateOptions>]
  > = [
    ["PR 0", { prNumber: 0 }],
    ["a fractional PR", { prNumber: 1.5 }],
    ["a PR beyond the environment ID", { prNumber: 1_000_000_000 }],
    ["an empty token", { accessToken: Redacted.make("") }],
  ];

  for (const [name, options] of invalidOptions) {
    test(`refuses ${name} before any request`, async () => {
      const storage = syntheticStorage(bucket);
      const exit = await run(
        storage,
        (state) => state.list(stageRequest()),
        options
      );
      expect(failureOf(exit).message).toBe(failures.scope);
      expect(storage.calls).toHaveLength(0);
    });
  }
});
