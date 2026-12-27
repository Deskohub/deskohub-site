import { describe, expect, jest, test } from "bun:test";
import {
  previewFoundationLogicalIds as foundationIds,
  previewEnvironmentResources,
  previewInitialServiceDependents,
  previewQueueEnqueuerLogicalId,
  previewQueueLogicalIds,
  previewQueueTopics,
  previewServiceLogicalIds,
  previewClosedServiceLogicalIds as serviceIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { sha256JsonHex } from "@deskohub/workspace-cloud-run/sha256";
import type { ResourceState } from "alchemy/State/ResourceState";
import * as Redacted from "effect/Redacted";
import { runOnRealClock } from "../real-clock.test-utils";
import type { PreviewQueueTopic } from "./preview-environment-queues";
import {
  previewFoundationQueues,
  previewQueueStateContract,
} from "./preview-foundation-queues";
import {
  finishPreviewQueueMarker,
  finishUpdatedQueueMarker,
  type PreviewQueueMarkerOptions,
} from "./preview-queue-removal-recovery";
import {
  type SyntheticCall,
  type SyntheticStorage,
  syntheticStorage,
  syntheticToken,
} from "./preview-registry-state.test-utils";
import {
  bucket,
  expectConfined,
  leaseKey,
  prefixOf,
  prNumber,
  rowKeyOf,
  rowValue,
  untyped,
  withStatus,
} from "./preview-retirement-state.test-utils";

runOnRealClock();

const all = [...previewQueueTopics];
const queueOf = (topic: PreviewQueueTopic) => previewQueueLogicalIds[topic];
const queueIds = new Set(all.map(queueOf));
const topicOf = new Map(all.map((topic) => [queueOf(topic), topic]));
const [firstTopic = "workspace-cache-invalidation"] = all;
const unqueued = [...foundationIds, ...serviceIds].filter(
  (id) => !queueIds.has(id)
);
const suffixes = all.map((_, index) => all.slice(index));
const services: ReadonlyArray<string> = Object.values(previewServiceLogicalIds);

/** Each unqueued row's dependents once no topic publishes. */
const downstreamOf = (id: string) =>
  (previewInitialServiceDependents[id] ?? []).filter((dependent) =>
    serviceIds.includes(dependent)
  );

/** A `created` queue row exactly as the draining declaration persists it. */
const queueRow = (topic: PreviewQueueTopic, pr = prNumber): ResourceState => {
  const queue = previewFoundationQueues(pr).find(
    ({ logicalId }) => logicalId === queueOf(topic)
  );
  if (!queue) throw new Error(`no queue ${topic}`);
  const [, project = "", location = "", queueId = ""] =
    /^projects\/([^/]+)\/locations\/([^/]+)\/queues\/([^/]+)$/.exec(
      queue.body.name
    ) ?? [];
  return {
    status: "created",
    namespace: undefined,
    fqn: queue.logicalId,
    logicalId: queue.logicalId,
    instanceId: `instance-${queue.logicalId}`,
    resourceType: "GCP.CloudTasks.Queue",
    providerVersion: 0,
    downstream: [],
    bindings: [],
    props: { queueId, location, retryConfig: { ...queue.body.retryConfig } },
    attr: {
      name: queue.body.name,
      queueId,
      project,
      location,
      state: "RUNNING",
      retryConfig: {
        ...queue.body.retryConfig,
        // Google answers durations with fractional seconds.
        minBackoff: "60.000s",
      },
      rateLimits: {
        maxDispatchesPerSecond: 500,
        maxConcurrentDispatches: 1000,
      },
      stackdriverLoggingConfig: { samplingRatio: 0 },
    },
    removalPolicy: "destroy",
    providerMode: "live",
  };
};

/** A survivor as the draining declaration persists it. */
const createdSurvivor = (id: string, pr = prNumber): object => {
  const topic = topicOf.get(id);
  return topic ? queueRow(topic, pr) : rowValue(id, downstreamOf(id));
};

/** A service row as a finished service update leaves it. */
const updatedService = (id: string): ResourceState => ({
  ...withStatus(rowValue(id, downstreamOf(id)), "updated"),
  resourceType: "GCP.Run.Service",
});

/** Every service `updated`, every other survivor `created`. */
const updatedSurvivor = (id: string, pr = prNumber): object =>
  services.includes(id) ? updatedService(id) : createdSurvivor(id, pr);

/** The marker an interrupted removal of `topic`'s queue leaves. */
const markerOf = (topic: PreviewQueueTopic, pr = prNumber) =>
  withStatus(queueRow(topic, pr), "deleting");

/** As BucketState writes a row. */
const rowText = (value: object | string) => JSON.stringify(value, null, 2);

/** `text` as JSON, or the text itself when it is not JSON. */
const parsedOr = (text: string): object | string => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

interface Seeded {
  readonly storage: SyntheticStorage;
  readonly remaining: ReadonlyArray<PreviewQueueTopic>;
  readonly target: string;
  readonly survivors: ReadonlyArray<string>;
  readonly generations: Record<string, string>;
  readonly markerGeneration: string;
  readonly markerDigest: string;
}

/**
 * The stage right after an interrupted removal of `remaining[0]`: the
 * survivors as `created` rows and that queue's row as `deleting`.
 */
const seed = ({
  remaining = all,
  storage = syntheticStorage(bucket),
  pr = prNumber,
  survivorAt = (id: string): object | string => createdSurvivor(id, pr),
  marker,
}: {
  remaining?: ReadonlyArray<PreviewQueueTopic>;
  storage?: SyntheticStorage;
  pr?: number;
  survivorAt?: (id: string) => object | string;
  marker?: string;
} = {}): Seeded => {
  const [first] = remaining;
  if (first === undefined) throw new Error("no queue");
  const survivors = [...unqueued, ...remaining.slice(1).map(queueOf)];
  const generations = Object.fromEntries(
    survivors.map((id) => [
      id,
      storage.put(rowKeyOf(id, pr), rowText(survivorAt(id))).generation,
    ])
  );
  const text = marker ?? rowText(markerOf(first, pr));
  const markerGeneration = storage.put(
    rowKeyOf(queueOf(first), pr),
    text
  ).generation;
  return {
    storage,
    remaining,
    target: queueOf(first),
    survivors,
    generations,
    markerGeneration,
    markerDigest: sha256JsonHex(parsedOr(text)),
  };
};

/** Answers `owned()` and records every call and answer. */
const authorizer = () => {
  const answers: Array<boolean> = [];
  let ownedAfter: (() => Promise<boolean>) | undefined;
  const authorize = async (owned: () => Promise<boolean>) => {
    ownedAfter = owned;
    const answer = await owned();
    answers.push(answer);
    return answer;
  };
  return {
    answers,
    authorize,
    /** `owned()` called again once `authorize` returned. */
    lateOwned: () => ownedAfter?.() ?? Promise.resolve(undefined),
  };
};

const finishWith = (
  entry: typeof finishPreviewQueueMarker,
  seeded: Seeded,
  options: Partial<PreviewQueueMarkerOptions> = {}
) =>
  entry({
    prNumber,
    accessToken: Redacted.make(syntheticToken),
    request: seeded.storage.request,
    generations: seeded.generations,
    remaining: seeded.remaining,
    markerGeneration: seeded.markerGeneration,
    markerDigest: seeded.markerDigest,
    authorize: authorizer().authorize,
    recheck: authorizer().authorize,
    ...options,
  });

const finish = (
  seeded: Seeded,
  options: Partial<PreviewQueueMarkerOptions> = {}
) => finishWith(finishPreviewQueueMarker, seeded, options);

const finishUpdated = (
  seeded: Seeded,
  options: Partial<PreviewQueueMarkerOptions> = {}
) => finishWith(finishUpdatedQueueMarker, seeded, options);

const leaseless = (calls: ReadonlyArray<SyntheticCall>) =>
  calls.filter(
    (call) =>
      !(
        call.url.searchParams.get("name") ??
        decodeURIComponent(call.url.pathname)
      ).endsWith("__lease__.json")
  );

/** No row was uploaded, and no row delete went anywhere but `expected`. */
const expectNoRowChanges = (
  { storage }: Seeded,
  expected: ReadonlyArray<string> = []
) => {
  const changes = leaseless(storage.calls).filter(
    (call) => call.method === "POST" || call.method === "DELETE"
  );
  expect(changes.filter((call) => call.method === "POST")).toEqual([]);
  expect(
    changes.map(
      (call) =>
        `${decodeURIComponent(call.url.pathname).split("/o/")[1]}@${call.url.searchParams.get("ifGenerationMatch")}`
    )
  ).toEqual([...expected]);
};

/** Every row stands as seeded, and no lease remains. */
const expectUntouched = (seeded: Seeded) => {
  const { storage, generations, target, markerGeneration } = seeded;
  expect(storage.objects.has(leaseKey)).toBe(false);
  for (const [id, generation] of Object.entries(generations)) {
    expect(storage.objects.get(rowKeyOf(id))?.generation).toBe(generation);
  }
  expect(storage.objects.get(rowKeyOf(target))?.generation).toBe(
    markerGeneration
  );
  expectNoRowChanges(seeded);
};

const stageIds = (seeded: Seeded) => [...seeded.survivors, seeded.target];

describe("finishing an interrupted queue removal", () => {
  test("the final decision needs a fresh proof and cannot reuse the initial lease reader", async () => {
    const seeded = seed({ remaining: all });
    const first = authorizer();
    const last = authorizer();
    let earlier: boolean | undefined;
    const result = await finish(seeded, {
      authorize: first.authorize,
      recheck: async (owned) => {
        earlier = await first.lateOwned();
        await last.authorize(owned);
        return false;
      },
    });
    expect(result).toBeUndefined();
    expect(earlier).toBe(false);
    expect(first.answers).toEqual([true]);
    expect(last.answers).toEqual([true]);
    expect(await last.lateOwned()).toBe(false);
    expectUntouched(seeded);
  });

  for (const remaining of suffixes) {
    const removed = queueOf(remaining[0] ?? firstTopic);
    test(`deletes only ${removed}'s marker with ${remaining.length - 1} later queues`, async () => {
      const seeded = seed({ remaining });
      const { storage, target, markerGeneration, generations } = seeded;
      const auth = authorizer();
      const result = await finish(seeded, { authorize: auth.authorize });

      expect(result).toEqual({ generations });
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result?.generations)).toBe(true);
      expect(auth.answers).toEqual([true]);
      expect(await auth.lateOwned()).toBe(false);
      expect(storage.objects.has(rowKeyOf(target))).toBe(false);
      for (const [id, generation] of Object.entries(generations)) {
        expect(storage.objects.get(rowKeyOf(id))?.generation).toBe(generation);
      }
      expect(storage.objects.has(leaseKey)).toBe(false);
      expectNoRowChanges(seeded, [`${rowKeyOf(target)}@${markerGeneration}`]);
      expectConfined(storage.calls, stageIds(seeded));
    });
  }

  test("reads every row again after authorization, before the delete", async () => {
    const seeded = seed();
    const ids = stageIds(seeded);
    let atAuthorize = 0;
    const result = await finish(seeded, {
      authorize: async () => {
        atAuthorize = seeded.storage.calls.length;
        return true;
      },
    });
    expect(result).toBeDefined();
    const reads = (calls: ReadonlyArray<SyntheticCall>) =>
      calls
        .filter(
          (call) =>
            call.method === "GET" && call.url.searchParams.has("generation")
        )
        .map((call) => decodeURIComponent(call.url.pathname).split("/o/")[1]);
    const rowKeys = ids.map((id) => rowKeyOf(id)).sort();
    const before = reads(seeded.storage.calls.slice(0, atAuthorize));
    const after = reads(seeded.storage.calls.slice(atAuthorize));
    expect(before.filter((key) => key !== leaseKey).sort()).toEqual(rowKeys);
    expect(after.filter((key) => key !== leaseKey).sort()).toEqual(rowKeys);
  });

  test("leaves another PR's stage untouched", async () => {
    const storage = syntheticStorage(bucket);
    seed({ storage, pr: 1879 });
    const before = [...storage.objects].filter(([key]) =>
      key.startsWith(prefixOf(1879))
    );
    const seeded = seed({ storage });
    expect(await finish(seeded)).toBeDefined();
    expect(
      [...storage.objects].filter(([key]) => key.startsWith(prefixOf(1879)))
    ).toEqual(before);
    expectConfined(storage.calls, stageIds(seeded));
  });

  test("refuses the marker of another PR's queue in this stage", async () => {
    const storage = syntheticStorage(bucket);
    const seeded = seed({
      storage,
      marker: rowText(markerOf(firstTopic, 1879)),
    });
    expect(await finish(seeded)).toBeUndefined();
    expectUntouched(seeded);
  });
});

describe("before any request", () => {
  const refused: ReadonlyArray<
    [string, (seeded: Seeded) => Partial<PreviewQueueMarkerOptions>]
  > = [
    ["a PR number that is not positive", () => ({ prNumber: 0 })],
    [
      "a token that is not redacted",
      () => ({ accessToken: untyped(JSON.stringify(syntheticToken)) }),
    ],
    ["a missing recheck", () => ({ recheck: untyped("null") })],
    ["a missing transport", () => ({ request: untyped("null") })],
    ["no remaining queue", () => ({ remaining: [] })],
    ["a prefix instead of a suffix", () => ({ remaining: all.slice(0, -1) })],
    ["queues out of order", () => ({ remaining: [...all].reverse() })],
    [
      "the generations before the removal",
      ({ generations, target, markerGeneration }) => ({
        generations: { ...generations, [target]: markerGeneration },
      }),
    ],
    [
      "the generations of one queue fewer",
      ({ generations }) => ({ generations, remaining: all.slice(1) }),
    ],
    [
      "a missing survivor",
      ({ generations, survivors }) => {
        const { [survivors[0] ?? ""]: _, ...rest } = generations;
        return { generations: rest };
      },
    ],
    [
      "an enqueuer grant row",
      ({ generations, target }) => ({
        generations: {
          ...generations,
          [previewQueueEnqueuerLogicalId(target, "api")]: "7",
        },
      }),
    ],
    [
      "a survivor generation that is not canonical",
      ({ generations, survivors }) => ({
        generations: { ...generations, [survivors[0] ?? ""]: "01" },
      }),
    ],
    ["a zero marker generation", () => ({ markerGeneration: "0" })],
    ["a padded marker generation", () => ({ markerGeneration: "07" })],
    [
      "a numeric marker generation",
      ({ markerGeneration }) => ({
        markerGeneration: untyped(markerGeneration),
      }),
    ],
    [
      "an uppercase marker digest",
      ({ markerDigest }) => ({ markerDigest: markerDigest.toUpperCase() }),
    ],
    [
      "a short marker digest",
      ({ markerDigest }) => ({ markerDigest: markerDigest.slice(1) }),
    ],
    [
      "a prefixed marker digest",
      ({ markerDigest }) => ({ markerDigest: `sha256:${markerDigest}` }),
    ],
    ["no authorize callback", () => ({ authorize: untyped("true") })],
  ];

  for (const [name, options] of refused) {
    test(`refuse ${name}`, async () => {
      const seeded = seed();
      const auth = authorizer();
      expect(
        await finish(seeded, { authorize: auth.authorize, ...options(seeded) })
      ).toBeUndefined();
      expect(seeded.storage.calls).toEqual([]);
      expect(auth.answers).toEqual([]);
    });
  }

  test("refuse options whose getters throw", async () => {
    const seeded = seed();
    const options = {
      prNumber,
      accessToken: Redacted.make(syntheticToken),
      request: seeded.storage.request,
      generations: seeded.generations,
      remaining: seeded.remaining,
      markerGeneration: seeded.markerGeneration,
      authorize: authorizer().authorize,
      recheck: authorizer().authorize,
      get markerDigest(): string {
        throw new Error("boom");
      },
    };
    expect(await finishPreviewQueueMarker(options)).toBeUndefined();
    expect(seeded.storage.calls).toEqual([]);
  });
});

describe("refusing a marker that is not exactly the journaled one", () => {
  const [first = "workspace-cache-invalidation"] = all;
  const marker = markerOf(first);
  const edited = (edit: (row: ResourceState) => object) =>
    rowText(edit(marker));
  const attr = (row: ResourceState) => ({ ...row.attr });

  const markers: ReadonlyArray<[string, string]> = [
    ["a created row", rowText(queueRow(first))],
    ["an updated row", rowText(withStatus(queueRow(first), "updated"))],
    [
      "a row with bindings",
      edited((row) => ({ ...row, bindings: [{ sid: "x" }] })),
    ],
    [
      "a row with dependents",
      edited((row) => ({ ...row, downstream: ["Other"] })),
    ],
    ["an adopting row", edited((row) => ({ ...row, adopting: true }))],
    [
      "an adoption-blocked row",
      edited((row) => ({ ...row, adoptionBlocked: "migrated-fqn" })),
    ],
    [
      "a row with incomplete props",
      edited((row) => ({ ...row, propsIncomplete: true })),
    ],
    ["a row with an unknown field", edited((row) => ({ ...row, extra: 1 }))],
    ["a nested row", edited((row) => ({ ...row, namespace: { id: "x" } }))],
    ["a retained row", edited((row) => ({ ...row, removalPolicy: "retain" }))],
    ["a local row", edited((row) => ({ ...row, providerMode: "local" }))],
    [
      "another resource type",
      edited((row) => ({ ...row, resourceType: "GCP.IAM.Member" })),
    ],
    [
      "another queue's row",
      rowText({
        ...markerOf(all[1] ?? first),
        fqn: queueOf(first),
        logicalId: queueOf(first),
      }),
    ],
    [
      "changed retry props",
      edited((row) => ({
        ...row,
        props: { ...row.props, retryConfig: { maxAttempts: 1 } },
      })),
    ],
    [
      "an extra prop",
      edited((row) => ({
        ...row,
        props: { ...row.props, state: "PAUSED" },
      })),
    ],
    [
      "a paused queue",
      edited((row) => ({ ...row, attr: { ...attr(row), state: "PAUSED" } })),
    ],
    [
      "a queue with a target override",
      edited((row) => ({
        ...row,
        attr: { ...attr(row), httpTarget: { uri: "https://example.invalid" } },
      })),
    ],
    [
      "a purged queue",
      edited((row) => ({
        ...row,
        attr: { ...attr(row), purgeTime: "2026-12-16T00:00:00Z" },
      })),
    ],
    [
      "a queue at changed rate limits",
      edited((row) => ({
        ...row,
        attr: {
          ...attr(row),
          rateLimits: {
            maxDispatchesPerSecond: 1,
            maxConcurrentDispatches: 1000,
          },
        },
      })),
    ],
    [
      "a queue at another retry duration",
      edited((row) => ({
        ...row,
        attr: {
          ...attr(row),
          retryConfig: {
            ...attr(row).retryConfig,
            maxBackoff: "901s",
          },
        },
      })),
    ],
    [
      "a queue of another name",
      edited((row) => ({
        ...row,
        attr: { ...attr(row), name: `${attr(row).name}x` },
      })),
    ],
    ["text that is not JSON", "{"],
    ["a JSON list", "[]"],
  ];

  for (const [name, text] of markers) {
    test(`refuse ${name}`, async () => {
      const seeded = seed({ marker: text });
      const auth = authorizer();
      expect(
        await finish(seeded, { authorize: auth.authorize })
      ).toBeUndefined();
      expect(auth.answers).toEqual([]);
      expectUntouched(seeded);
      expect(seeded.storage.objects.has(leaseKey)).toBe(false);
    });
  }

  test("refuse another digest", async () => {
    const seeded = seed();
    const auth = authorizer();
    expect(
      await finish(seeded, {
        authorize: auth.authorize,
        markerDigest: sha256JsonHex({ ...marker, instanceId: "other" }),
      })
    ).toBeUndefined();
    expect(auth.answers).toEqual([]);
    expectUntouched(seeded);
  });

  test("accept the same marker with keys in another order", async () => {
    const reordered = Object.fromEntries(Object.entries(marker).reverse());
    const seeded = seed({ marker: rowText(reordered) });
    expect(
      await finish(seeded, { markerDigest: sha256JsonHex(marker) })
    ).toBeDefined();
  });

  test("refuse a marker at another generation", async () => {
    const seeded = seed();
    const auth = authorizer();
    const rewritten = seeded.storage.put(
      rowKeyOf(seeded.target),
      rowText(marker)
    );
    expect(await finish(seeded, { authorize: auth.authorize })).toBeUndefined();
    expect(auth.answers).toEqual([]);
    expect(seeded.storage.objects.get(rowKeyOf(seeded.target))).toEqual(
      rewritten
    );
    expectNoRowChanges(seeded);
  });

  test("refuse a missing marker", async () => {
    const seeded = seed();
    seeded.storage.objects.delete(rowKeyOf(seeded.target));
    const auth = authorizer();
    expect(await finish(seeded, { authorize: auth.authorize })).toBeUndefined();
    expect(auth.answers).toEqual([]);
    expectNoRowChanges(seeded);
  });
});

describe("refusing a stage other than the survivors at their pins", () => {
  const [first = "workspace-cache-invalidation", second = first] = all;
  const survivor = unqueued[0] ?? "";
  const drifts: ReadonlyArray<[string, (seeded: Seeded) => void]> = [
    [
      "a survivor at another generation",
      ({ storage }) => {
        const key = rowKeyOf(survivor);
        storage.put(key, storage.objects.get(key)?.text ?? "");
      },
    ],
    [
      "a missing survivor",
      ({ storage }) => storage.objects.delete(rowKeyOf(survivor)),
    ],
    [
      "a later queue's marker",
      ({ storage }) =>
        storage.put(rowKeyOf(queueOf(second)), rowText(markerOf(second))),
    ],
    [
      "the removed queue's enqueuer grant",
      ({ storage }) =>
        storage.put(
          rowKeyOf(previewQueueEnqueuerLogicalId(queueOf(first), "api")),
          rowText(
            rowValue(previewQueueEnqueuerLogicalId(queueOf(first), "api"), [])
          )
        ),
    ],
    [
      "a stack output",
      ({ storage }) => storage.put(`${prefixOf()}__stack_output__.json`, "{}"),
    ],
    [
      "another deploy's lease",
      ({ storage }) =>
        storage.put(
          leaseKey,
          JSON.stringify({ token: "other", expiresAt: Date.now() + 60_000 })
        ),
    ],
  ];

  for (const [name, drift] of drifts) {
    test(`refuse ${name}`, async () => {
      const seeded = seed();
      drift(seeded);
      const auth = authorizer();
      expect(
        await finish(seeded, { authorize: auth.authorize })
      ).toBeUndefined();
      expect(auth.answers).toEqual([]);
      expect(
        seeded.storage.objects.get(rowKeyOf(seeded.target))?.generation
      ).toBe(seeded.markerGeneration);
      expectNoRowChanges(seeded);
    });
  }

  const rows: ReadonlyArray<[string, (id: string) => object | string]> = [
    [
      "a deleting survivor",
      (id) => withStatus(rowValue(id, downstreamOf(id)), "deleting"),
    ],
    [
      "an updated survivor",
      (id) => withStatus(rowValue(id, downstreamOf(id)), "updated"),
    ],
    [
      "a survivor that depends on the removed queue",
      (id) => rowValue(id, [...downstreamOf(id), queueOf(first)]),
    ],
    [
      "a survivor with incomplete props",
      (id) => ({ ...rowValue(id, downstreamOf(id)), propsIncomplete: true }),
    ],
    ["a survivor of another logical ID", () => rowValue("Other", [])],
    ["a survivor that is not JSON", () => "{"],
  ];

  for (const [name, row] of rows) {
    test(`refuse ${name}`, async () => {
      const seeded = seed({
        survivorAt: (id) =>
          id === survivor ? row(id) : rowValue(id, downstreamOf(id)),
      });
      const auth = authorizer();
      expect(
        await finish(seeded, { authorize: auth.authorize })
      ).toBeUndefined();
      expect(auth.answers).toEqual([]);
      expectUntouched(seeded);
    });
  }
});

describe("authorization", () => {
  const answers: ReadonlyArray<[string, () => Promise<boolean>]> = [
    ["false", async () => false],
    ["a truthy value", async () => untyped("1")],
    ["the string true", async () => untyped('"true"')],
    ["a rejection", () => Promise.reject(new Error("denied"))],
    [
      "a synchronous throw",
      () => {
        throw new Error("denied");
      },
    ],
  ];

  for (const [name, answer] of answers) {
    test(`deletes nothing after ${name}`, async () => {
      const seeded = seed();
      let calls = 0;
      expect(
        await finish(seeded, {
          authorize: () => {
            calls += 1;
            return answer();
          },
        })
      ).toBeUndefined();
      expect(calls).toBe(1);
      expectUntouched(seeded);
      expect(seeded.storage.objects.has(leaseKey)).toBe(false);
    });
  }

  test("owned() sees a survivor that changed during authorization", async () => {
    const seeded = seed();
    const key = rowKeyOf(seeded.survivors[0] ?? "");
    let owned: boolean | undefined;
    const result = await finish(seeded, {
      authorize: async (check) => {
        seeded.storage.put(key, seeded.storage.objects.get(key)?.text ?? "");
        owned = await check();
        return true;
      },
    });
    expect(owned).toBe(false);
    expect(result).toBeUndefined();
    expectNoRowChanges(seeded);
    expect(seeded.storage.objects.has(leaseKey)).toBe(false);
  });

  test("refuses a survivor that changed after owned() answered", async () => {
    const seeded = seed();
    const key = rowKeyOf(seeded.survivors.at(-1) ?? "");
    let owned: boolean | undefined;
    const result = await finish(seeded, {
      authorize: async (check) => {
        owned = await check();
        seeded.storage.put(key, seeded.storage.objects.get(key)?.text ?? "");
        return true;
      },
    });
    expect(owned).toBe(true);
    expect(result).toBeUndefined();
    expect(
      seeded.storage.objects.get(rowKeyOf(seeded.target))?.generation
    ).toBe(seeded.markerGeneration);
    expectNoRowChanges(seeded);
    expect(seeded.storage.objects.has(leaseKey)).toBe(false);
  });

  test("refuses a lease taken over during authorization", async () => {
    const seeded = seed();
    let owned: boolean | undefined;
    const result = await finish(seeded, {
      authorize: async (check) => {
        seeded.storage.put(
          leaseKey,
          JSON.stringify({ token: "other", expiresAt: Date.now() + 60_000 })
        );
        owned = await check();
        return true;
      },
    });
    expect(owned).toBe(false);
    expect(result).toBeUndefined();
    expect(
      seeded.storage.objects.get(rowKeyOf(seeded.target))?.generation
    ).toBe(seeded.markerGeneration);
    expectNoRowChanges(seeded);
    expect(seeded.storage.objects.has(leaseKey)).toBe(true);
  });

  test("refuses a lease lost after owned() answered", async () => {
    const seeded = seed();
    const result = await finish(seeded, {
      authorize: async (check) => {
        const owned = await check();
        seeded.storage.objects.delete(leaseKey);
        return owned;
      },
    });
    expect(result).toBeUndefined();
    expectNoRowChanges(seeded);
  });
});

describe("faults", () => {
  const fail = (status: number) =>
    new Response(JSON.stringify({ error: { code: status } }), { status });

  test("never retries a failed marker delete", async () => {
    for (const status of [412, 404, 500, 503]) {
      const seeded = seed();
      seeded.storage.intercept((call) =>
        call.method === "DELETE" &&
        decodeURIComponent(call.url.pathname).endsWith(`${seeded.target}.json`)
          ? fail(status)
          : undefined
      );
      expect(await finish(seeded)).toBeUndefined();
      expectNoRowChanges(seeded, [
        `${rowKeyOf(seeded.target)}@${seeded.markerGeneration}`,
      ]);
    }
  });

  test("answers nothing for a delete whose transport fails", async () => {
    const seeded = seed();
    seeded.storage.intercept((call) => {
      if (
        call.method === "DELETE" &&
        !call.url.pathname.endsWith("__lease__.json")
      ) {
        throw new Error("reset");
      }
      return undefined;
    });
    expect(await finish(seeded)).toBeUndefined();
    expectNoRowChanges(seeded, [
      `${rowKeyOf(seeded.target)}@${seeded.markerGeneration}`,
    ]);
  });

  const listings: ReadonlyArray<[string, (seeded: Seeded) => Response]> = [
    ["a failed listing", () => fail(503)],
    [
      "a continued listing",
      ({ storage }) =>
        new Response(
          JSON.stringify({
            items: [...storage.objects]
              .filter(([key]) => key.startsWith(prefixOf()))
              .map(([name, { generation }]) => ({ name, generation })),
            nextPageToken: "more",
          }),
          { status: 200 }
        ),
    ],
    [
      "a listing that names a row twice",
      ({ storage }) => {
        const items = [...storage.objects]
          .filter(([key]) => key.startsWith(prefixOf()))
          .map(([name, { generation }]) => ({ name, generation }));
        return new Response(
          JSON.stringify({ items: [...items, ...items.slice(0, 1)] }),
          {
            status: 200,
          }
        );
      },
    ],
  ];

  for (const [name, answer] of listings) {
    for (const when of ["before", "after"] as const) {
      test(`refuses ${name} ${when} authorization`, async () => {
        const seeded = seed();
        let authorized = false;
        seeded.storage.intercept((call) =>
          call.method === "GET" &&
          !call.url.pathname.includes("/o/") &&
          authorized === (when === "after")
            ? answer(seeded)
            : undefined
        );
        const result = await finish(seeded, {
          authorize: async () => {
            authorized = true;
            return true;
          },
        });
        expect(result).toBeUndefined();
        expect(authorized).toBe(when === "after");
        expectNoRowChanges(seeded);
      });
    }
  }

  test("refuses a row read at another generation", async () => {
    const seeded = seed();
    seeded.storage.intercept((call) =>
      call.method === "GET" &&
      decodeURIComponent(call.url.pathname).endsWith(`${seeded.target}.json`)
        ? new Response(
            seeded.storage.objects.get(rowKeyOf(seeded.target))?.text,
            {
              status: 200,
              headers: { "x-goog-generation": "1" },
            }
          )
        : undefined
    );
    expect(await finish(seeded)).toBeUndefined();
    expectNoRowChanges(seeded);
  });
});

describe("finishing an interrupted queue removal after a service update", () => {
  const seedUpdated = (
    options: Omit<NonNullable<Parameters<typeof seed>[0]>, "survivorAt"> = {}
  ) =>
    seed({ ...options, survivorAt: (id) => updatedSurvivor(id, options.pr) });

  test("the stage keeps every service among the survivors", () => {
    for (const remaining of suffixes) {
      expect(seedUpdated({ remaining }).survivors).toEqual(
        expect.arrayContaining([...services])
      );
    }
  });

  for (const remaining of suffixes) {
    const removed = queueOf(remaining[0] ?? firstTopic);
    test(`deletes only ${removed}'s marker with ${remaining.length - 1} later queues`, async () => {
      const seeded = seedUpdated({ remaining });
      const { storage, target, markerGeneration, generations } = seeded;
      const first = authorizer();
      const last = authorizer();
      const result = await finishUpdated(seeded, {
        authorize: first.authorize,
        recheck: last.authorize,
      });

      expect(result).toEqual({ generations });
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result?.generations)).toBe(true);
      expect(first.answers).toEqual([true]);
      expect(last.answers).toEqual([true]);
      expect(await first.lateOwned()).toBe(false);
      expect(await last.lateOwned()).toBe(false);
      expect(storage.objects.has(rowKeyOf(target))).toBe(false);
      for (const [id, generation] of Object.entries(generations)) {
        expect(storage.objects.get(rowKeyOf(id))?.generation).toBe(generation);
      }
      expect(storage.objects.has(leaseKey)).toBe(false);
      expectNoRowChanges(seeded, [`${rowKeyOf(target)}@${markerGeneration}`]);
      expectConfined(storage.calls, stageIds(seeded));
    });
  }

  test("the original completion refuses the updated stage", async () => {
    for (const remaining of suffixes) {
      const seeded = seedUpdated({ remaining });
      const auth = authorizer();
      expect(
        await finish(seeded, { authorize: auth.authorize })
      ).toBeUndefined();
      expect(auth.answers).toEqual([]);
      expectUntouched(seeded);
      expect(seeded.storage.objects.has(leaseKey)).toBe(false);
    }
  });

  test("inline options cannot switch the original completion to updated rows", async () => {
    const seeded = seedUpdated();
    const auth = authorizer();
    const switches = untyped<Partial<PreviewQueueMarkerOptions>>(
      JSON.stringify({
        mode: "updated",
        variant: "updated",
        status: "updated",
        updated: true,
        statuses: { [services[0] ?? ""]: "updated" },
      })
    );
    expect(
      await finish(seeded, {
        ...switches,
        authorize: auth.authorize,
        ...{ settled: () => () => true, select: () => true },
      })
    ).toBeUndefined();
    expect(auth.answers).toEqual([]);
    expectUntouched(seeded);
  });

  test("the updated completion refuses the stage before any update", async () => {
    const seeded = seed();
    const auth = authorizer();
    expect(
      await finishUpdated(seeded, { authorize: auth.authorize })
    ).toBeUndefined();
    expect(auth.answers).toEqual([]);
    expectUntouched(seeded);
  });

  const [service = ""] = services;
  const [nonService = ""] = unqueued.filter((id) => !services.includes(id));
  const [laterQueue = firstTopic] = all.slice(1);
  const rows: ReadonlyArray<[string, string, object | string]> = [
    ["a created service", service, rowValue(service, downstreamOf(service))],
    [
      "a created service of the Cloud Run type",
      service,
      {
        ...rowValue(service, downstreamOf(service)),
        resourceType: "GCP.Run.Service",
      },
    ],
    [
      "an updating service",
      service,
      { ...updatedService(service), status: "updating" },
    ],
    [
      "a deleting service",
      service,
      { ...updatedService(service), status: "deleting" },
    ],
    [
      "an updated service with its old snapshot",
      service,
      { ...updatedService(service), old: rowValue(service, []) },
    ],
    [
      "an updated service with a null old snapshot",
      service,
      { ...updatedService(service), old: null },
    ],
    [
      "an updated service that is retained",
      service,
      { ...updatedService(service), removalPolicy: "retain" },
    ],
    [
      "an updated service without a removal policy",
      service,
      (() => {
        const { removalPolicy: _, ...row } = updatedService(service);
        return row;
      })(),
    ],
    [
      "an updated row of another resource type",
      service,
      { ...updatedService(service), resourceType: "Synthetic.Preview" },
    ],
    [
      "an updated service still adopting",
      service,
      { ...updatedService(service), adopting: true },
    ],
    [
      "an updated service with incomplete props",
      service,
      { ...updatedService(service), propsIncomplete: true },
    ],
    [
      "an updated service whose adoption was blocked",
      service,
      { ...updatedService(service), adoptionBlocked: "migrated-fqn" },
    ],
    [
      "an updated service that depends on the removed queue",
      service,
      {
        ...updatedService(service),
        downstream: [...downstreamOf(service), queueOf(firstTopic)],
      },
    ],
    [
      "an updated service under another logical ID",
      service,
      { ...updatedService(service), fqn: "Other", logicalId: "Other" },
    ],
    [
      "an updated row that is not a service",
      nonService,
      {
        ...withStatus(
          rowValue(nonService, downstreamOf(nonService)),
          "updated"
        ),
        resourceType: "GCP.Run.Service",
      },
    ],
    [
      "an updated later queue",
      queueOf(laterQueue),
      withStatus(queueRow(laterQueue), "updated"),
    ],
    [
      "a later queue's marker",
      queueOf(laterQueue),
      withStatus(queueRow(laterQueue), "deleting"),
    ],
    ["a service that is not JSON", service, "{"],
  ];

  for (const [name, id, row] of rows) {
    test(`refuse ${name}`, async () => {
      const seeded = seedUpdated();
      const key = rowKeyOf(id);
      const placed = seeded.storage.put(key, rowText(row)).generation;
      const generations = { ...seeded.generations, [id]: placed };
      const auth = authorizer();
      expect(
        await finishUpdated(seeded, { authorize: auth.authorize, generations })
      ).toBeUndefined();
      expect(auth.answers).toEqual([]);
      expectUntouched({ ...seeded, generations });
      expect(seeded.storage.objects.has(leaseKey)).toBe(false);
    });
  }

  test("refuses every mix of created and updated services", async () => {
    const full = 2 ** services.length - 1;
    for (let mask = 1; mask < full; mask += 1) {
      const updated = services.filter((_, index) => mask & (1 << index));
      const seeded = seed({
        survivorAt: (id) =>
          updated.includes(id) ? updatedService(id) : createdSurvivor(id),
      });
      const auth = authorizer();
      expect(
        await finishUpdated(seeded, { authorize: auth.authorize })
      ).toBeUndefined();
      expect(
        await finish(seeded, { authorize: auth.authorize })
      ).toBeUndefined();
      expect(auth.answers).toEqual([]);
      expectUntouched(seeded);
    }
  });

  test("refuses a stale marker", async () => {
    const seeded = seedUpdated();
    const rewritten = seeded.storage.put(
      rowKeyOf(seeded.target),
      rowText(markerOf(firstTopic))
    );
    const auth = authorizer();
    expect(
      await finishUpdated(seeded, { authorize: auth.authorize })
    ).toBeUndefined();
    expect(auth.answers).toEqual([]);
    expect(seeded.storage.objects.get(rowKeyOf(seeded.target))).toEqual(
      rewritten
    );
    expectNoRowChanges(seeded);
  });

  test("refuses a marker of another digest", async () => {
    const seeded = seedUpdated();
    const auth = authorizer();
    expect(
      await finishUpdated(seeded, {
        authorize: auth.authorize,
        markerDigest: sha256JsonHex({
          ...markerOf(firstTopic),
          instanceId: "other",
        }),
      })
    ).toBeUndefined();
    expect(auth.answers).toEqual([]);
    expectUntouched(seeded);
  });

  test("deletes nothing when the final permission is withdrawn", async () => {
    const seeded = seedUpdated();
    const first = authorizer();
    const last = authorizer();
    const result = await finishUpdated(seeded, {
      authorize: first.authorize,
      recheck: async (owned) => {
        await last.authorize(owned);
        return false;
      },
    });
    expect(result).toBeUndefined();
    expect(first.answers).toEqual([true]);
    expect(last.answers).toEqual([true]);
    expect(await last.lateOwned()).toBe(false);
    expectUntouched(seeded);
    expect(seeded.storage.objects.has(leaseKey)).toBe(false);
  });

  test("refuses a service updated again between the two decisions", async () => {
    const seeded = seedUpdated();
    const key = rowKeyOf(service);
    let recheckCalls = 0;
    const result = await finishUpdated(seeded, {
      authorize: async (owned) => {
        const answer = await owned();
        seeded.storage.put(key, rowText(updatedService(service)));
        return answer;
      },
      recheck: async () => {
        recheckCalls += 1;
        return true;
      },
    });
    expect(result).toBeUndefined();
    expect(recheckCalls).toBe(0);
    expect(
      seeded.storage.objects.get(rowKeyOf(seeded.target))?.generation
    ).toBe(seeded.markerGeneration);
    expectNoRowChanges(seeded);
  });

  test("never retries a failed marker delete", async () => {
    for (const status of [412, 404, 500]) {
      const seeded = seedUpdated();
      seeded.storage.intercept((call) =>
        call.method === "DELETE" &&
        decodeURIComponent(call.url.pathname).endsWith(`${seeded.target}.json`)
          ? new Response(JSON.stringify({ error: { code: status } }), {
              status,
            })
          : undefined
      );
      expect(await finishUpdated(seeded)).toBeUndefined();
      expectNoRowChanges(seeded, [
        `${rowKeyOf(seeded.target)}@${seeded.markerGeneration}`,
      ]);
    }
  });

  test("leaves a sibling PR's updated stage untouched", async () => {
    const storage = syntheticStorage(bucket);
    seedUpdated({ storage, pr: 1879 });
    const sibling = () =>
      [...storage.objects].filter(([key]) => key.startsWith(prefixOf(1879)));
    const before = sibling();
    const seeded = seedUpdated({ storage });
    expect(await finishUpdated(seeded)).toBeDefined();
    expect(sibling()).toEqual(before);
    expectConfined(storage.calls, stageIds(seeded));
  });

  test("refuses a sibling PR's marker in this stage", async () => {
    const seeded = seedUpdated({
      marker: rowText(markerOf(firstTopic, 1879)),
    });
    expect(await finishUpdated(seeded)).toBeUndefined();
    expectUntouched(seeded);
  });
});

test("a queue attribute check never lets a caller opt out of strict decoding", () => {
  const resources = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  const topic = "workspace-cache-invalidation";
  const { matches } = previewQueueStateContract(resources, topic);
  const { attr } = queueRow(topic);
  expect(matches(attr)).toBe(true);
  expect(
    Reflect.apply(matches, undefined, [
      { ...attr, extra: true },
      { onExcessProperty: "ignore" },
    ])
  ).toBe(false);
});

test.each(["authorize", "recheck"] as const)(
  "a stalled %s releases the lease without changing any row",
  async (step) => {
    const seeded = seed();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<boolean>();
    let late: (() => Promise<boolean>) | undefined;
    const stalled = (owned: () => Promise<boolean>) => {
      // Scope the fake clock to this decision. Storage uses real asynchronous I/O.
      jest.useFakeTimers();
      late = owned;
      started.resolve();
      return gate.promise;
    };
    try {
      let done = false;
      const pending = finish(seeded, {
        [step]: stalled,
        request: (input, init) => {
          if (late) jest.useRealTimers();
          return seeded.storage.request(input, init);
        },
      }).then((value) => {
        done = true;
        return value;
      });
      await started.promise;
      jest.advanceTimersByTime(29_999);
      await Promise.resolve();
      expect(done).toBe(false);
      expect(seeded.storage.objects.has(leaseKey)).toBe(true);
      jest.advanceTimersByTime(1);
      expect(await pending).toBeUndefined();
      gate.resolve(true);
      expect(await late?.()).toBe(false);
      expectUntouched(seeded);
      expectNoRowChanges(seeded);
    } finally {
      jest.useRealTimers();
      gate.resolve(false);
    }
  }
);
