import { describe, expect, test } from "bun:test";
import {
  previewEnvironmentResources,
  previewEnvironmentState,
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
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import {
  previewRegistryStateFailures as failures,
  makePreviewRegistryState,
  type PreviewRegistryStateOptions,
} from "./preview-registry-state";
import {
  json,
  type SyntheticBody,
  type SyntheticCall,
  type SyntheticStorage,
  syntheticStorage,
  syntheticToken,
} from "./preview-registry-state.test-utils";

const prNumber = 4242;
const bucket = previewEnvironmentState.bucket;

const stageOf = (pr: number) =>
  previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: pr,
  }).environment_id;
const prefixOf = (pr: number) => `${previewRegistryStack}/${stageOf(pr)}/`;
const rowKeyOf = (pr: number) =>
  `${prefixOf(pr)}${previewRegistryLogicalId}.json`;
const leaseKeyOf = (pr: number) => `${prefixOf(pr)}__lease__.json`;
const stageRequest = (pr = prNumber) => ({
  stack: previewRegistryStack,
  stage: stageOf(pr),
});
const rowRequest = (pr = prNumber) => ({
  ...stageRequest(pr),
  fqn: previewRegistryLogicalId,
});

const rowValue = (
  status: "creating" | "created",
  note = "first"
): ResourceState => {
  const base: Omit<CreatingResourceState, "status"> = {
    kind: "resource",
    resourceType: "GCP.ArtifactRegistry.Repository",
    namespace: undefined,
    fqn: previewRegistryLogicalId,
    logicalId: previewRegistryLogicalId,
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

const rowText = (overrides: Readonly<Record<string, string>> = {}) =>
  JSON.stringify({ ...rowValue("created", "preexisting"), ...overrides });

const setRow = (
  state: StateService,
  status: "creating" | "created",
  note?: string
) => state.set({ ...rowRequest(), value: rowValue(status, note) });

const run = <A>(
  storage: SyntheticStorage,
  body: (state: StateService) => Effect.Effect<A, StateStoreError>,
  options: Partial<PreviewRegistryStateOptions> = {}
) =>
  Effect.gen(function* () {
    const state = yield* makePreviewRegistryState({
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

/** A promise the test opens once. */
const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
};

/** Resolves once `ready()` holds, checking every few milliseconds for up to 5 s. */
const until = async (ready: () => boolean) => {
  for (let attempt = 0; attempt < 1000 && !ready(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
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

const isRowUpload = (pr: number) => (call: SyntheticCall) =>
  call.method === "POST" && call.url.searchParams.get("name") === rowKeyOf(pr);
const isLeaseUpload = (call: SyntheticCall) =>
  call.method === "POST" &&
  call.url.searchParams.get("name") === leaseKeyOf(prNumber);

/** Every request stays inside the PR's stage, authorized and conditional. */
const expectConfined = (calls: ReadonlyArray<SyntheticCall>, pr = prNumber) => {
  const objectPath = `/storage/v1/b/${bucket}/o`;
  const keys = [rowKeyOf(pr), leaseKeyOf(pr)];
  for (const { method, url, init } of calls) {
    expect(url.origin).toBe("https://storage.googleapis.com");
    expect(new Headers(init.headers).get("authorization")).toBe(
      `Bearer ${syntheticToken}`
    );
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    if (method === "GET" && url.pathname === objectPath) {
      expect(url.searchParams.get("prefix")).toBe(prefixOf(pr));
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
      expect(method === "DELETE" ? [leaseKeyOf(pr)] : keys).toContain(key);
      expect(
        url.searchParams.get(
          method === "DELETE" ? "ifGenerationMatch" : "generation"
        )
      ).toMatch(/^[1-9][0-9]*$/);
    }
  }
};

describe("a first deploy", () => {
  test("creates the row, replaces only its own generation and releases the lease", async () => {
    const storage = syntheticStorage(bucket);
    const exit = await run(storage, (state) =>
      Effect.gen(function* () {
        const before = yield* state.list(stageRequest());
        const absent = yield* state.get(rowRequest());
        yield* setRow(state, "creating");
        yield* setRow(state, "created");
        const row = yield* state.get(rowRequest());
        const after = yield* state.list(stageRequest());
        return { before, absent, status: row?.status, after };
      })
    );
    expect(exit).toEqual(
      Exit.succeed({
        before: [],
        absent: undefined,
        status: "created",
        after: [previewRegistryLogicalId],
      })
    );
    expect([...storage.objects.keys()]).toEqual([rowKeyOf(prNumber)]);

    const rowUploads = storage.calls.filter(isRowUpload(prNumber));
    expect(
      rowUploads.map((call) => call.url.searchParams.get("ifGenerationMatch"))
    ).toEqual(["0", expect.stringMatching(/^[1-9][0-9]*$/)]);
    // The second write named the generation the first one produced, which
    // the final row superseded.
    expect(rowUploads[1]?.url.searchParams.get("ifGenerationMatch")).not.toBe(
      storage.objects.get(rowKeyOf(prNumber))?.generation
    );
    expect(
      storage.calls
        .filter(isLeaseUpload)[0]
        ?.url.searchParams.get("ifGenerationMatch")
    ).toBe("0");
    expect(
      storage.calls.filter((call) => call.method === "DELETE")
    ).toHaveLength(1);
    expectConfined(storage.calls);
  });

  test("renews the lease at the generation it holds", async () => {
    const storage = syntheticStorage(bucket);
    const leaseGeneration = () =>
      storage.objects.get(leaseKeyOf(prNumber))?.generation;
    const exit = await Effect.gen(function* () {
      const state = yield* makePreviewRegistryState({
        prNumber,
        accessToken: Redacted.make(syntheticToken),
        request: storage.request,
      });
      yield* state.list(stageRequest());
      const held = leaseGeneration();
      yield* TestClock.adjust("21 seconds");
      yield* Effect.promise(() => until(() => leaseGeneration() !== held));
      const renewed = storage.objects.get(leaseKeyOf(prNumber))?.generation;
      return { held, renewed };
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(SecureRandom.layerWebCrypto, TestClock.layer())
      ),
      Effect.runPromiseExit
    );
    const { held, renewed } = Exit.isSuccess(exit)
      ? exit.value
      : { held: "", renewed: "" };
    expect(held).toMatch(/^[1-9][0-9]*$/);
    expect(renewed).not.toBe(held);
    expect(
      storage.calls
        .filter(isLeaseUpload)
        .map((call) => call.url.searchParams.get("ifGenerationMatch"))
    ).toEqual(["0", String(held)]);
    expect(storage.objects.has(leaseKeyOf(prNumber))).toBe(false);
    expectConfined(storage.calls);
  });

  test("keeps sibling PRs in separate stages", async () => {
    const storage = syntheticStorage(bucket);
    for (const pr of [7, 70]) {
      const exit = await run(
        storage,
        (state) =>
          Effect.gen(function* () {
            yield* state.set({ ...rowRequest(pr), value: rowValue("created") });
            return yield* state.list(stageRequest(pr));
          }),
        { prNumber: pr }
      );
      expect(exit).toEqual(Exit.succeed([previewRegistryLogicalId]));
    }
    expect([...storage.objects.keys()].sort()).toEqual(
      [rowKeyOf(70), rowKeyOf(7)].sort()
    );

    storage.calls.length = 0;
    const exit = await run(storage, (state) => state.get(rowRequest(70)), {
      prNumber: 7,
    });
    expect(failureOf(exit).message).toBe(failures.scope);
    expect(
      storage.calls.some((call) => call.url.href.includes(stageOf(70)))
    ).toBe(false);
    expectConfined(storage.calls, 7);
  });
});

describe("row writes", () => {
  test("read a preexisting row but never replace it", async () => {
    const storage = syntheticStorage(bucket);
    const original = storage.put(rowKeyOf(prNumber), rowText());
    const exit = await run(storage, (state) =>
      Effect.gen(function* () {
        const row = yield* state.get(rowRequest());
        const first = yield* Effect.exit(setRow(state, "creating"));
        const second = yield* Effect.exit(setRow(state, "created"));
        return { status: row?.status, first, second };
      })
    );
    if (!Exit.isSuccess(exit))
      throw new Error("Expected the inspection to succeed");
    expect(exit.value.status).toBe("created");
    expect(failureOf(exit.value.first).message).toBe(failures.conflict);
    expect(failureOf(exit.value.second).message).toBe(failures.closed);
    expect(storage.calls.filter(isRowUpload(prNumber))).toHaveLength(1);
    expect(storage.objects.get(rowKeyOf(prNumber))).toEqual(original);
    expectConfined(storage.calls);
  });

  test("close after the row changes outside this store", async () => {
    const storage = syntheticStorage(bucket);
    const exit = await run(storage, (state) =>
      Effect.gen(function* () {
        yield* setRow(state, "creating");
        yield* Effect.sync(() =>
          storage.put(rowKeyOf(prNumber), rowText({ status: "creating" }))
        );
        const changed = yield* Effect.exit(setRow(state, "created"));
        const after = yield* Effect.exit(setRow(state, "created", "again"));
        return { changed, after };
      })
    );
    if (!Exit.isSuccess(exit)) throw new Error("Expected the run to finish");
    expect(failureOf(exit.value.changed).message).toBe(failures.conflict);
    expect(failureOf(exit.value.after).message).toBe(failures.closed);
    expect(storage.calls.filter(isRowUpload(prNumber))).toHaveLength(2);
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
        "malformed metadata",
        () => Response.json({ name: "other", generation: "1" }),
      ],
      [
        "metadata for another object",
        () =>
          Response.json({
            bucket,
            name: leaseKeyOf(prNumber),
            generation: "9",
          }),
      ],
    ];

  for (const [name, answer] of uncertain) {
    test(`close after ${name}, without retrying`, async () => {
      const storage = syntheticStorage(bucket);
      storage.intercept((call) =>
        isRowUpload(prNumber)(call) ? answer() : undefined
      );
      const exit = await run(storage, (state) =>
        Effect.gen(function* () {
          const first = yield* Effect.exit(setRow(state, "creating"));
          storage.intercept(undefined);
          const second = yield* Effect.exit(setRow(state, "creating"));
          return { first, second };
        })
      );
      if (!Exit.isSuccess(exit)) throw new Error("Expected the run to finish");
      expect(failureOf(exit.value.first).message).toBe(failures.unwritable);
      expect(failureOf(exit.value.second).message).toBe(failures.closed);
      expect(storage.calls.filter(isRowUpload(prNumber))).toHaveLength(1);
      expect(storage.objects.has(rowKeyOf(prNumber))).toBe(false);
    });
  }

  test("close when a request outlasts its deadline", async () => {
    const storage = syntheticStorage(bucket);
    const upload = gate();
    storage.intercept((call) => {
      if (!isRowUpload(prNumber)(call)) return undefined;
      upload.open();
      return new Promise<Response>((_, reject) =>
        call.init.signal?.addEventListener("abort", () =>
          reject(new Error("aborted"))
        )
      );
    });
    const exit = await Effect.gen(function* () {
      const state = yield* makePreviewRegistryState({
        prNumber,
        accessToken: Redacted.make(syntheticToken),
        request: storage.request,
      });
      const write = yield* Effect.forkChild(setRow(state, "creating"));
      yield* Effect.promise(() => upload.opened);
      yield* TestClock.adjust("16 seconds");
      const first = yield* Effect.exit(Fiber.join(write));
      const second = yield* Effect.exit(setRow(state, "creating"));
      return { first, second };
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(SecureRandom.layerWebCrypto, TestClock.layer())
      ),
      Effect.runPromiseExit
    );
    if (!Exit.isSuccess(exit)) throw new Error("Expected the run to finish");
    expect(failureOf(exit.value.first).message).toBe(failures.unwritable);
    expect(failureOf(exit.value.second).message).toBe(failures.closed);
    const sent = storage.calls.find(isRowUpload(prNumber));
    expect(sent?.init.signal?.aborted).toBe(true);
  });

  test("close when two writes of the row overlap", async () => {
    const storage = syntheticStorage(bucket);
    const arrived = gate();
    const released = gate();
    storage.intercept(async (call) => {
      if (isRowUpload(prNumber)(call)) {
        arrived.open();
        await released.opened;
      }
      return undefined;
    });
    const exit = await run(storage, (state) =>
      Effect.gen(function* () {
        const pending = yield* Effect.forkChild(setRow(state, "creating"));
        yield* Effect.promise(() => arrived.opened);
        const overlapping = yield* Effect.exit(setRow(state, "created"));
        released.open();
        const first = yield* Effect.exit(Fiber.join(pending));
        const after = yield* Effect.exit(setRow(state, "created"));
        return { first, overlapping, after };
      })
    );
    if (!Exit.isSuccess(exit)) throw new Error("Expected the run to finish");
    expect(Exit.isSuccess(exit.value.first)).toBe(true);
    expect(failureOf(exit.value.overlapping).message).toBe(failures.closed);
    expect(failureOf(exit.value.after).message).toBe(failures.closed);
    expect(storage.calls.filter(isRowUpload(prNumber))).toHaveLength(1);
  });

  test("keeps an unintercepted synthetic storage write in flight across microtasks", async () => {
    const storage = syntheticStorage(bucket);
    const uploadUrl = `https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o?uploadType=media&name=${encodeURIComponent(rowKeyOf(prNumber))}&ifGenerationMatch=0`;
    let settled = false;
    const pending = storage
      .request(uploadUrl, { method: "POST", body: rowText() })
      .then((response) => {
        settled = true;
        return response;
      });
    expect(storage.calls).toHaveLength(1);
    expect(settled).toBe(false);
    expect(storage.objects.has(rowKeyOf(prNumber))).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(storage.objects.has(rowKeyOf(prNumber))).toBe(false);
    const response = await pending;
    expect(settled).toBe(true);
    expect(response.status).toBe(200);
    expect(storage.objects.has(rowKeyOf(prNumber))).toBe(true);
  });
});

describe("the stage", () => {
  const foreignKeys = [
    `${prefixOf(prNumber)}__stack_output__.json`,
    `${prefixOf(prNumber)}OtherRepository.json`,
    `${prefixOf(prNumber)}nested/${previewRegistryLogicalId}.json`,
    prefixOf(prNumber),
  ];

  for (const key of foreignKeys) {
    test(`refuses a stage holding ${key.slice(prefixOf(prNumber).length) || "its folder key"}`, async () => {
      const storage = syntheticStorage(bucket);
      storage.put(key, "{}");
      const exit = await run(storage, (state) => state.list(stageRequest()));
      expect(failureOf(exit).message).toBe(failures.foreign);
      expect(storage.objects.has(key)).toBe(true);
      expect(storage.calls.filter(isRowUpload(prNumber))).toHaveLength(0);
      expectConfined(storage.calls);
    });
  }

  const listing =
    (body: SyntheticBody, status = 200) =>
    () =>
      json(status, body);
  const item = (generation = "5") => ({ name: rowKeyOf(prNumber), generation });
  const badListings: ReadonlyArray<[string, () => Response]> = [
    [
      "a continued listing",
      listing({ items: [item()], nextPageToken: "next" }),
    ],
    [
      "a listing with extra fields",
      listing({ items: [item()], prefixes: ["x/"] }),
    ],
    [
      "an item with extra fields",
      listing({ items: [{ ...item(), size: "1" }] }),
    ],
    ["a malformed generation", listing({ items: [item("0")] })],
    ["a non-numeric generation", listing({ items: [item("abc")] })],
    ["a duplicate item", listing({ items: [item("5"), item("6")] })],
    ["a non-JSON listing", () => new Response("not json")],
    ["a refused listing", listing({ error: { code: 403 } }, 403)],
    ["a missing bucket", listing({ error: { code: 404 } }, 404)],
    [
      "a redirect",
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://example.test/" },
        }),
    ],
    [
      "an oversized listing",
      listing({ items: [item()], pad: "x".repeat(20_000) }),
    ],
  ];

  for (const [name, answer] of badListings) {
    test(`reads ${name} as unreadable`, async () => {
      const storage = syntheticStorage(bucket);
      storage.intercept((call) =>
        call.method === "GET" && call.url.searchParams.has("prefix")
          ? answer()
          : undefined
      );
      const exit = await run(storage, (state) => state.list(stageRequest()));
      expect(failureOf(exit).message).toBe(failures.unreadable);
      expectConfined(storage.calls);
    });
  }

  const badRows: ReadonlyArray<[string, string]> = [
    ["a non-JSON row", "{not json"],
    [
      "a row for another resource",
      rowText({ fqn: "Other", logicalId: "Other" }),
    ],
    ["a row that is not an object", "[]"],
  ];

  for (const [name, text] of badRows) {
    test(`refuses ${name}`, async () => {
      const storage = syntheticStorage(bucket);
      storage.put(rowKeyOf(prNumber), text);
      const exit = await run(storage, (state) => state.get(rowRequest()));
      expect(failureOf(exit).message).toBe(failures.malformed);
    });
  }

  test("refuses a malformed lease held by another deploy", async () => {
    const storage = syntheticStorage(bucket);
    storage.put(
      leaseKeyOf(prNumber),
      JSON.stringify({ token: "", expiresAt: 0 })
    );
    const exit = await run(storage, (state) => state.list(stageRequest()));
    expect(failureOf(exit).message).toBe(failures.malformed);
    expect(storage.calls.filter(isLeaseUpload)).toHaveLength(1);
    expect(
      storage.calls.filter((call) => call.method === "DELETE")
    ).toHaveLength(0);
  });

  test("leaves a live lease of another deploy alone", async () => {
    const storage = syntheticStorage(bucket);
    const lease = storage.put(
      leaseKeyOf(prNumber),
      JSON.stringify({ token: "other-deploy", expiresAt: Date.now() + 60_000 })
    );
    const exit = await run(storage, (state) => state.list(stageRequest()));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(storage.objects.get(leaseKeyOf(prNumber))).toEqual(lease);
    expect(storage.calls.filter(isLeaseUpload)).toHaveLength(1);
  });

  const movedReads: ReadonlyArray<[string, (call: SyntheticCall) => Response]> =
    [
      ["the row is gone", () => new Response("{}", { status: 404 })],
      [
        "another generation answers",
        () =>
          new Response(rowText(), { headers: { "x-goog-generation": "1" } }),
      ],
      ["the generation header is missing", () => new Response(rowText())],
    ];

  for (const [name, answer] of movedReads) {
    test(`reads a row as changing when ${name}`, async () => {
      const storage = syntheticStorage(bucket);
      storage.put(rowKeyOf(prNumber), rowText());
      storage.intercept((call) =>
        call.method === "GET" &&
        call.url.searchParams.get("alt") === "media" &&
        call.url.pathname.endsWith(encodeURIComponent(rowKeyOf(prNumber)))
          ? answer(call)
          : undefined
      );
      const exit = await run(storage, (state) => state.get(rowRequest()));
      expect(failureOf(exit).message).toBe(failures.changing);
    });
  }

  test("refuses an oversized row", async () => {
    const storage = syntheticStorage(bucket);
    storage.put(rowKeyOf(prNumber), rowText({ pad: "x".repeat(300 * 1024) }));
    const exit = await run(storage, (state) => state.get(rowRequest()));
    expect(failureOf(exit).message).toBe(failures.unreadable);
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
    ["row deletes", (state) => state.delete(rowRequest())],
    ["stage deletes", (state) => state.deleteStack(stageRequest())],
    [
      "stack deletes",
      (state) => state.deleteStack({ stack: previewRegistryStack }),
    ],
    ["stage listings", (state) => state.listStages(previewRegistryStack)],
    ["stack listings", (state) => state.listStacks()],
    [
      "another stack",
      (state) =>
        state.get({
          ...rowRequest(),
          stack: "DeskohubWorkspacePreviewEnvironment",
        }),
    ],
    [
      "another resource",
      (state) =>
        state.set({
          ...rowRequest(),
          fqn: "Other",
          value: rowValue("creating"),
        }),
    ],
  ];

  for (const [name, operation] of refused) {
    test(`refuses ${name}`, async () => {
      const storage = syntheticStorage(bucket);
      const row = storage.put(rowKeyOf(prNumber), rowText());
      const exit = await run(storage, operation);
      expect(failureOf(exit).message).toBe(failures.scope);
      expect(storage.objects.get(rowKeyOf(prNumber))).toEqual(row);
      expect(storage.calls.filter(isRowUpload(prNumber))).toHaveLength(0);
      expectConfined(storage.calls);
    });
  }

  test("refuses a row body for another resource", async () => {
    const storage = syntheticStorage(bucket);
    const exit = await run(storage, (state) =>
      state.set({
        ...rowRequest(),
        value: { ...rowValue("creating"), logicalId: "Other" },
      })
    );
    expect(failureOf(exit).message).toBe(failures.scope);
    expect(storage.calls.filter(isRowUpload(prNumber))).toHaveLength(0);
  });

  test("keeps provider answers and credentials out of its errors", async () => {
    const marker = "provider-secret-marker";
    for (const answer of [
      () =>
        new Response(
          JSON.stringify({ error: { message: `${marker} ${syntheticToken}` } }),
          { status: 403 }
        ),
      () => Promise.reject(new Error(`${marker} ${syntheticToken}`)),
    ]) {
      const storage = syntheticStorage(bucket);
      storage.intercept(answer);
      const exit = await run(storage, (state) => state.list(stageRequest()));
      const error = failureOf(exit);
      expect(Object.values(failures)).toContain(error.message);
      expect(error.cause).toBeUndefined();
      expect(JSON.stringify(error)).not.toContain(marker);
      expect(JSON.stringify(error)).not.toContain(syntheticToken);
    }
  });

  const invalidOptions: ReadonlyArray<
    [string, Partial<PreviewRegistryStateOptions>]
  > = [
    ["PR 0", { prNumber: 0 }],
    ["a negative PR", { prNumber: -1 }],
    ["a fractional PR", { prNumber: 1.5 }],
    ["NaN", { prNumber: Number.NaN }],
    ["a PR beyond the environment ID", { prNumber: 1_000_000_000 }],
    [
      "a token with a line break",
      { accessToken: Redacted.make("token\nX-Injected: 1") },
    ],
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
