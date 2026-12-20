import { describe, expect, test } from "bun:test";
import {
  previewEnvironmentState,
  previewQueueLogicalIds,
  previewRegistryLogicalId,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import {
  makePreviewRegistryRetirementState,
  type PreviewRegistryRetirementStateOptions,
} from "./preview-grant-retirement-state";
import {
  applyRegistryRetirement,
  type RegistryRetirementInput,
} from "./preview-registry-retirement";
import {
  accessToken,
  notFoundBody,
  registryOf,
  type SyntheticSandbox,
  syntheticSandbox,
} from "./preview-registry-retirement.test-utils";
import type { SyntheticCall } from "./preview-registry-state.test-utils";

const prNumber = 1878;
const sibling = 1879;
const { url, rowKey, leaseKey, prefix, props, registry } = registryOf(prNumber);

/** A promise the test opens once. */
const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
};

interface Removal {
  calls: number;
  answers: Array<boolean>;
  owned?: () => Promise<boolean>;
}

/** The controller's delete: it removes the repository only while owned. */
const honestRemove =
  (sandbox: SyntheticSandbox, removal: Removal, pr = prNumber) =>
  async (owned: () => Promise<boolean>) => {
    removal.calls += 1;
    removal.owned = owned;
    const answer = await owned();
    removal.answers.push(answer);
    if (answer !== true) return false;
    sandbox.forget(pr);
    return true;
  };

/** One PR's repository and row as the real registry creation leaves them. */
const created = async (prs: ReadonlyArray<number> = [prNumber]) => {
  const sandbox = syntheticSandbox(prs);
  const receipts = new Map<number, { created: string; generation: string }>();
  for (const pr of prs) receipts.set(pr, await sandbox.create(pr));
  const receipt = receipts.get(prNumber);
  if (!receipt) throw new Error("missing receipt");
  const removal: Removal = { calls: 0, answers: [] };
  const input: RegistryRetirementInput = {
    prNumber,
    accessToken,
    request: sandbox.request,
    generations: { [previewRegistryLogicalId]: receipt.generation },
    created: receipt.created,
    remove: honestRemove(sandbox, removal),
  };
  return {
    sandbox,
    receipt,
    receipts,
    removal,
    input,
    storageFrom: sandbox.storage.calls.length,
    googleFrom: sandbox.google.length,
  };
};

type Prepared = Awaited<ReturnType<typeof created>>;

const keyOf = ({ url: target }: SyntheticCall) =>
  target.searchParams.get("name") ??
  decodeURIComponent(target.pathname.split("/o/").at(-1) ?? "");

/** Every state change after the creation, as method, key and condition. */
const stateChanges = ({ sandbox, storageFrom }: Prepared) =>
  sandbox.storage.calls
    .slice(storageFrom)
    .filter((call) => call.method !== "GET")
    .map((call) => [
      call.method,
      keyOf(call),
      call.url.searchParams.get("ifGenerationMatch"),
    ]);

const googleCalls = ({ sandbox, googleFrom }: Prepared) =>
  sandbox.google.slice(googleFrom).map((call) => [call.method, call.url.href]);

const rowText = (sandbox: SyntheticSandbox, key = rowKey) =>
  sandbox.storage.objects.get(key)?.text;

const rowOf = (sandbox: SyntheticSandbox, key = rowKey) =>
  JSON.parse(rowText(sandbox, key) ?? "null");

/** The stored row fields a corrupted store might change. */
interface StoredRow {
  status: string;
  resourceType: string;
  removalPolicy?: string;
  providerMode?: string;
  namespace?: string;
  adopting?: boolean;
  adoptionBlocked?: string;
  propsIncomplete?: boolean;
  downstream: Array<string>;
  bindings: Array<{ sid: string; data: object }>;
  props: { repositoryId: string; labels: Record<string, string> };
  attr: {
    name: string;
    repositoryId: string;
    registryUri?: string;
    createTime?: string;
    kmsKeyName?: string;
    immutableTags: boolean;
    digest?: string;
    labels: Record<string, string>;
  };
}

/** Rewrites the row in place, at its generation, as a corrupted store. */
const editRow = (sandbox: SyntheticSandbox, edit: (row: StoredRow) => void) => {
  const object = sandbox.storage.objects.get(rowKey);
  if (!object) throw new Error("missing row");
  const row: StoredRow = JSON.parse(object.text);
  edit(row);
  object.text = JSON.stringify(row);
};

/** Only the lease came and went; nothing else changed anywhere. */
const expectUntouched = (prepared: Prepared, before: string | undefined) => {
  const { sandbox, receipt, removal } = prepared;
  expect(stateChanges(prepared)).toEqual([
    ["POST", leaseKey, "0"],
    ["DELETE", leaseKey, expect.stringMatching(/^[1-9][0-9]*$/)],
  ]);
  expect(googleCalls(prepared)).toEqual([]);
  expect(removal.calls).toBe(0);
  expect([...sandbox.storage.objects.keys()]).toEqual([rowKey]);
  expect(sandbox.storage.objects.get(rowKey)?.generation).toBe(
    receipt.generation
  );
  expect(rowText(sandbox)).toBe(String(before));
};

/** The row stands `deleting`, never deleted; the lease was released. */
const expectMarkedOnly = (prepared: Prepared) => {
  const { sandbox, receipt } = prepared;
  const changes = stateChanges(prepared);
  expect(changes.filter(([, key]) => key === rowKey)).toEqual([
    ["POST", rowKey, receipt.generation],
  ]);
  expect(changes.at(-1)?.[0]).toBe("DELETE");
  expect(changes.at(-1)?.[1]).toBe(leaseKey);
  expect(rowOf(sandbox).status).toBe("deleting");
  expect(sandbox.storage.objects.has(leaseKey)).toBe(false);
  expect(
    sandbox.google.some(
      (call) => call.method !== "GET" && call.url.href === url
    )
  ).toBe(false);
};

describe("removing one PR's image repository", () => {
  test("the creation's row is a created destroy leaf with the declared labels", async () => {
    const { sandbox, receipt } = await created();
    const row = rowOf(sandbox);
    expect(row.status).toBe("created");
    expect(row.removalPolicy).toBe("destroy");
    expect(row.providerMode).toBeUndefined();
    expect(row.downstream).toEqual([]);
    expect(row.bindings).toEqual([]);
    expect(row.props).toEqual(props);
    expect(row.attr.createTime).toBe(receipt.created);
    expect(row.attr.labels).toEqual(props.labels);
    expect(row.attr.name).toBe(registry.name);
    expect([...sandbox.storage.objects.keys()]).toEqual([rowKey]);
  }, 30000);

  test("deletes the repository once and then only its row", async () => {
    const prepared = await created();
    const { sandbox, receipt, removal, input } = prepared;
    const original = rowOf(sandbox);
    const result = await applyRegistryRetirement(input);
    expect(result).toEqual({ generations: {} });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result?.generations)).toBe(true);
    expect(removal).toMatchObject({ calls: 1, answers: [true] });
    // Ownership ends with the call.
    expect(await removal.owned?.()).toBe(false);
    expect(sandbox.repositories.size).toBe(0);
    expect(sandbox.storage.objects.size).toBe(0);

    const changes = stateChanges(prepared);
    const marker = sandbox.storage.calls
      .slice(prepared.storageFrom)
      .find((call) => call.method === "POST" && keyOf(call) === rowKey);
    expect(JSON.parse(String(marker?.init.body))).toEqual({
      ...original,
      status: "deleting",
    });
    const deleting = changes.find(
      ([method, key]) => method === "DELETE" && key === rowKey
    )?.[2];
    expect(changes).toEqual([
      ["POST", leaseKey, "0"],
      ["POST", rowKey, receipt.generation],
      ["DELETE", rowKey, deleting],
      ["DELETE", leaseKey, expect.stringMatching(/^[1-9][0-9]*$/)],
    ]);
    expect(deleting).not.toBe(receipt.generation);
    // Only the canonical readback reaches Google: no provider read or DELETE.
    expect(googleCalls(prepared)).toEqual([["GET", url]]);
    for (const call of sandbox.storage.calls.slice(prepared.storageFrom)) {
      expect(new Headers(call.init.headers).get("authorization")).toBe(
        `Bearer ${Redacted.value(accessToken)}`
      );
      expect(call.init.redirect).toBe("error");
      const listed = call.url.searchParams.get("prefix");
      if (listed !== null) expect(listed).toBe(prefix);
      else expect([rowKey, leaseKey]).toContain(keyOf(call));
    }
  }, 30000);

  test("leaves a sibling PR's repository and stage untouched", async () => {
    const prepared = await created([prNumber, sibling]);
    const { sandbox, receipts, input } = prepared;
    const other = registryOf(sibling);
    const otherRow = rowText(sandbox, other.rowKey);
    const otherGeneration = receipts.get(sibling)?.generation;
    expect(await applyRegistryRetirement(input)).toEqual({ generations: {} });
    expect(rowText(sandbox, other.rowKey)).toBe(otherRow);
    expect([...sandbox.storage.objects]).toEqual([
      [
        other.rowKey,
        { text: String(otherRow), generation: String(otherGeneration) },
      ],
    ]);
    expect(sandbox.repositories.has(other.registry.name)).toBe(true);
    expect(
      stateChanges(prepared).every(([, key]) => key?.startsWith(prefix))
    ).toBe(true);
  }, 30000);

  const siblingChanges: ReadonlyArray<
    readonly [
      string,
      (
        input: RegistryRetirementInput,
        other: { created: string; generation: string }
      ) => RegistryRetirementInput,
    ]
  > = [
    [
      "generation",
      (input, other) => ({
        ...input,
        generations: { [previewRegistryLogicalId]: other.generation },
      }),
    ],
    ["creation time", (input, other) => ({ ...input, created: other.created })],
    ["stage", (input) => ({ ...input, prNumber: sibling })],
  ];
  for (const [name, change] of siblingChanges) {
    test(`refuses a sibling PR's ${name} without a row change`, async () => {
      const prepared = await created([prNumber, sibling]);
      const { sandbox, receipts, input, removal } = prepared;
      const other = receipts.get(sibling);
      if (!other) throw new Error("missing sibling");
      const rows = [rowKey, registryOf(sibling).rowKey].map(
        (key) =>
          [key, structuredClone(sandbox.storage.objects.get(key))] as const
      );
      expect(
        await applyRegistryRetirement(change(input, other))
      ).toBeUndefined();
      expect(
        stateChanges(prepared).filter(
          ([, key]) => !key?.endsWith("__lease__.json")
        )
      ).toEqual([]);
      for (const [key, object] of rows)
        expect(sandbox.storage.objects.get(key)).toEqual(object);
      expect(removal.calls).toBe(0);
      expect(googleCalls(prepared)).toEqual([]);
      expect(sandbox.repositories.size).toBe(2);
    }, 30000);
  }
});

describe("before any provider call", () => {
  const edits: ReadonlyArray<readonly [string, (row: StoredRow) => void]> = [
    [
      "another creation time",
      (row) => (row.attr.createTime = "2026-12-16T09:00:00Z"),
    ],
    ["no creation time", (row) => delete row.attr.createTime],
    [
      "an ownership label in the attributes",
      (row) => (row.attr.labels["alchemy-stack"] = "x"),
    ],
    ["a foreign label", (row) => (row.attr.labels.owner = "someone")],
    ["a missing label", (row) => delete row.attr.labels["deskohub-preview-pr"]],
    [
      "another label in the props",
      (row) => (row.props.labels.owner = "someone"),
    ],
    [
      "another repository name",
      (row) => (row.attr.name = registryOf(sibling).registry.name),
    ],
    [
      "another repository ID",
      (row) => (row.attr.repositoryId = "wp-other-images"),
    ],
    [
      "another registry URI",
      (row) => (row.attr.registryUri = "europe-west1-docker.pkg.dev/x/y"),
    ],
    [
      "another repository in the props",
      (row) => (row.props.repositoryId = "wp-other-images"),
    ],
    ["a KMS key", (row) => (row.attr.kmsKeyName = "projects/x/keys/y")],
    ["mutable tags", (row) => (row.attr.immutableTags = false)],
    ["an unknown attribute", (row) => (row.attr.digest = "sha256:0")],
    ["the retain removal policy", (row) => (row.removalPolicy = "retain")],
    ["the protect removal policy", (row) => (row.removalPolicy = "protect")],
    ["no removal policy", (row) => delete row.removalPolicy],
    ["a creating status", (row) => (row.status = "creating")],
    ["a deleting status", (row) => (row.status = "deleting")],
    [
      "a dependent",
      (row) =>
        (row.downstream = [
          previewQueueLogicalIds["workspace-paid-fulfillment"],
        ]),
    ],
    ["a binding", (row) => (row.bindings = [{ sid: "Read", data: {} }])],
    ["an adoption marker", (row) => (row.adopting = true)],
    ["a blocked adoption", (row) => (row.adoptionBlocked = "unowned")],
    ["incomplete props", (row) => (row.propsIncomplete = true)],
    ["a local provider mode", (row) => (row.providerMode = "local")],
    ["a namespace", (row) => (row.namespace = "Other")],
    [
      "another resource type",
      (row) => (row.resourceType = "GCP.Storage.Bucket"),
    ],
  ];

  for (const [name, edit] of edits) {
    test(`refuse a row with ${name}`, async () => {
      const prepared = await created();
      editRow(prepared.sandbox, edit);
      const before = rowText(prepared.sandbox);
      expect(await applyRegistryRetirement(prepared.input)).toBeUndefined();
      expectUntouched(prepared, before);
    }, 30000);
  }

  test("refuse a foreign object in the stage without writing a row", async () => {
    const prepared = await created();
    const { sandbox, input } = prepared;
    sandbox.storage.put(`${prefix}__stack_output__.json`, "{}");
    const before = rowText(sandbox);
    expect(await applyRegistryRetirement(input)).toBeUndefined();
    expect(
      stateChanges(prepared).filter(([, key]) => key !== leaseKey)
    ).toEqual([]);
    expect(rowText(sandbox)).toBe(before);
    expect(prepared.removal.calls).toBe(0);
    expect(googleCalls(prepared)).toEqual([]);
  }, 30000);

  test("refuse a row that moved past its verified generation", async () => {
    const prepared = await created();
    const { sandbox, input, receipt } = prepared;
    const moved = sandbox.storage.put(rowKey, rowText(sandbox) ?? "");
    expect(moved.generation).not.toBe(receipt.generation);
    expect(await applyRegistryRetirement(input)).toBeUndefined();
    expect(
      stateChanges(prepared).filter(([, key]) => key !== leaseKey)
    ).toEqual([]);
    expect(prepared.removal.calls).toBe(0);
    expect(googleCalls(prepared)).toEqual([]);
  }, 30000);

  const invalid: ReadonlyArray<
    readonly [
      string,
      (input: RegistryRetirementInput) => RegistryRetirementInput,
    ]
  > = [
    [
      "a malformed creation time",
      (input) => ({ ...input, created: "yesterday" }),
    ],
    [
      "no remove callback",
      (input) => ({ ...input, remove: JSON.parse("null") }),
    ],
    ["a negative PR number", (input) => ({ ...input, prNumber: -prNumber })],
    [
      "a token that is not redacted",
      (input) => ({ ...input, accessToken: JSON.parse('"token"') }),
    ],
    ["no generations", (input) => ({ ...input, generations: {} })],
    [
      "a zero generation",
      (input) => ({
        ...input,
        generations: { [previewRegistryLogicalId]: "0" },
      }),
    ],
    [
      "a second row",
      (input) => ({
        ...input,
        generations: { ...input.generations, Other: "1" },
      }),
    ],
  ];
  for (const [name, change] of invalid) {
    test(`refuse ${name} before any request`, async () => {
      const prepared = await created();
      const input = change(prepared.input);
      expect(await applyRegistryRetirement(input)).toBeUndefined();
      expect(prepared.sandbox.storage.calls).toHaveLength(prepared.storageFrom);
      expect(googleCalls(prepared)).toEqual([]);
      expect(prepared.removal.calls).toBe(0);
    }, 30000);
  }
});

describe("the controller's delete", () => {
  const answers: ReadonlyArray<readonly [string, () => Promise<boolean>]> = [
    ["false", async () => false],
    ["a string", async () => JSON.parse('"true"')],
    ["a number", async () => JSON.parse("1")],
    ["an object", async () => JSON.parse('{"deleted":true}')],
    ["nothing", async () => Reflect.get({}, "missing")],
    ["a rejection", async () => Promise.reject(new Error("secret detail"))],
  ];
  for (const [name, answer] of answers) {
    test(`refuse ${name} and never delete the row`, async () => {
      const prepared = await created();
      const { sandbox, input, removal } = prepared;
      const result = await applyRegistryRetirement({
        ...input,
        remove: async (owned) => {
          removal.calls += 1;
          removal.answers.push(await owned());
          sandbox.forget(prNumber);
          return await answer();
        },
      });
      expect(result).toBeUndefined();
      expect(removal).toMatchObject({ calls: 1, answers: [true] });
      // No confirmation was even attempted.
      expect(googleCalls(prepared)).toEqual([]);
      expectMarkedOnly(prepared);
      // The row is no longer at its receipt: a retry cannot resume.
      const again = await applyRegistryRetirement(input);
      expect(again).toBeUndefined();
      expect(removal.calls).toBe(1);
    }, 30000);
  }

  const readbacks: ReadonlyArray<readonly [string, () => Response]> = [
    [
      "the repository still present",
      () => Response.json({ name: registry.name }),
    ],
    [
      "a NOT_FOUND without Google's error",
      () => new Response("", { status: 404 }),
    ],
    [
      "another error status",
      () =>
        Response.json(
          { error: { code: 404, status: "PERMISSION_DENIED" } },
          { status: 404 }
        ),
    ],
    [
      "a server error",
      () => Response.json(notFoundBody(registry.id), { status: 500 }),
    ],
    [
      "a forbidden answer",
      () => Response.json(notFoundBody(registry.id), { status: 403 }),
    ],
    [
      "a redirect",
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://example.com" },
        }),
    ],
  ];
  for (const [name, answer] of readbacks) {
    test(`refuse ${name} after a claimed delete`, async () => {
      const prepared = await created();
      const { sandbox, input, removal } = prepared;
      sandbox.intercept((call) =>
        call.method === "GET" && call.url.href === url ? answer() : undefined
      );
      expect(await applyRegistryRetirement(input)).toBeUndefined();
      expect(removal).toMatchObject({ calls: 1, answers: [true] });
      expect(googleCalls(prepared)).toEqual([["GET", url]]);
      expectMarkedOnly(prepared);
    }, 30000);
  }

  test("refuse a claimed delete that left the repository in place", async () => {
    const prepared = await created();
    const { sandbox, input } = prepared;
    expect(
      await applyRegistryRetirement({ ...input, remove: async () => true })
    ).toBeUndefined();
    expect(sandbox.repositories.has(registry.name)).toBe(true);
    expect(googleCalls(prepared)).toEqual([["GET", url]]);
    expectMarkedOnly(prepared);
  }, 30000);

  test("refuse a delete of another PR's repository", async () => {
    const prepared = await created([prNumber, sibling]);
    const { sandbox, input, removal } = prepared;
    expect(
      await applyRegistryRetirement({
        ...input,
        remove: honestRemove(sandbox, removal, sibling),
      })
    ).toBeUndefined();
    expect(sandbox.repositories.has(registry.name)).toBe(true);
    expectMarkedOnly(prepared);
  }, 30000);

  test("deny ownership and the row delete after the lease was taken", async () => {
    const prepared = await created();
    const { sandbox, input, removal } = prepared;
    const result = await applyRegistryRetirement({
      ...input,
      remove: async (owned) => {
        sandbox.storage.put(
          leaseKey,
          JSON.stringify({ token: "other", expiresAt: Date.now() + 60_000 })
        );
        removal.calls += 1;
        removal.answers.push(await owned());
        // Even a controller that deletes anyway cannot confirm.
        sandbox.forget(prNumber);
        return true;
      },
    });
    expect(result).toBeUndefined();
    expect(removal).toMatchObject({ calls: 1, answers: [false] });
    const changes = stateChanges(prepared);
    expect(changes.filter(([, key]) => key === rowKey)).toEqual([
      ["POST", rowKey, prepared.receipt.generation],
    ]);
    expect(rowOf(sandbox).status).toBe("deleting");
    // The other deploy's lease stays.
    expect(sandbox.storage.objects.has(leaseKey)).toBe(true);
  }, 30000);

  test("deny ownership and the row delete after another writer moved the row", async () => {
    const prepared = await created();
    const { sandbox, input, removal } = prepared;
    let moved: string | undefined;
    const result = await applyRegistryRetirement({
      ...input,
      remove: async (owned) => {
        moved = sandbox.storage.put(rowKey, rowText(sandbox) ?? "").generation;
        removal.calls += 1;
        removal.answers.push(await owned());
        sandbox.forget(prNumber);
        return true;
      },
    });
    expect(result).toBeUndefined();
    expect(removal).toMatchObject({ calls: 1, answers: [false] });
    expect(
      stateChanges(prepared).filter(
        ([method, key]) => method === "DELETE" && key === rowKey
      )
    ).toEqual([]);
    expect(sandbox.storage.objects.get(rowKey)?.generation).toBe(moved);
  }, 30000);

  test("answer ownership only while the delete runs", async () => {
    const prepared = await created();
    const { sandbox, input } = prepared;
    const asked: Array<boolean> = [];
    let kept: (() => Promise<boolean>) | undefined;
    expect(
      await applyRegistryRetirement({
        ...input,
        remove: async (owned) => {
          kept = owned;
          asked.push(await owned(), await owned());
          sandbox.forget(prNumber);
          return true;
        },
      })
    ).toEqual({ generations: {} });
    expect(asked).toEqual([true, true]);
    expect(await kept?.()).toBe(false);
  }, 30000);

  test("keeps the deleting row and lease in place while the confirmation readback is in flight", async () => {
    const prepared = await created();
    const { sandbox, input, removal } = prepared;
    const arrived = gate();
    const released = gate();
    sandbox.intercept(async (call) => {
      if (call.method === "GET" && call.url.href === url) {
        arrived.open();
        await released.opened;
      }
      return undefined;
    });
    let settled = false;
    const retirement = applyRegistryRetirement(input).then((result) => {
      settled = true;
      return result;
    });
    await arrived.opened;
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(removal).toMatchObject({ calls: 1, answers: [true] });
    expect(sandbox.repositories.size).toBe(0);
    expect(googleCalls(prepared)).toEqual([["GET", url]]);
    expect(rowOf(sandbox).status).toBe("deleting");
    expect(sandbox.storage.objects.has(leaseKey)).toBe(true);
    released.open();
    expect(await retirement).toEqual({ generations: {} });
    expect(settled).toBe(true);
    expect(sandbox.storage.objects.size).toBe(0);
    sandbox.intercept(undefined);
    let readbackSettled = false;
    const readback = sandbox
      .request(url, { method: "GET" })
      .then((response) => {
        readbackSettled = true;
        return response;
      });
    expect(readbackSettled).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(readbackSettled).toBe(false);
    expect((await readback).status).toBe(404);
  }, 30000);
});

describe("the registry retirement state", () => {
  const run = <A, E>(
    effect: Effect.Effect<A, E, Scope.Scope | SecureRandom.SecureRandom>
  ) =>
    effect.pipe(
      Effect.scoped,
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.runPromiseExit
    );

  const options = (
    request: PreviewRegistryRetirementStateOptions["request"]
  ): PreviewRegistryRetirementStateOptions => ({
    prNumber,
    accessToken,
    request,
    generations: { [previewRegistryLogicalId]: "1700000000000004" },
  });

  const refusals: ReadonlyArray<
    readonly [
      string,
      (
        base: PreviewRegistryRetirementStateOptions
      ) => PreviewRegistryRetirementStateOptions,
    ]
  > = [
    [
      "a stack option",
      (base) => Object.assign({ stack: previewEnvironmentState.stack }, base),
    ],
    [
      "a step option",
      (base) => Object.assign({ stepId: "frontend-invoker-account" }, base),
    ],
    [
      "a symbol option",
      (base) => Object.assign({ [Symbol("stack")]: "x" }, base),
    ],
    [
      "an environment stack row",
      (base) => ({
        ...base,
        generations: {
          [previewQueueLogicalIds["workspace-paid-fulfillment"]]: "1",
        },
      }),
    ],
    [
      "a symbol generation",
      (base) => ({
        ...base,
        generations: { ...base.generations, [Symbol("row")]: "1" },
      }),
    ],
    [
      "a leading zero",
      (base) => ({
        ...base,
        generations: { [previewRegistryLogicalId]: "01" },
      }),
    ],
    ["PR zero", (base) => ({ ...base, prNumber: 0 })],
  ];
  for (const [name, change] of refusals) {
    test(`refuse ${name} before any request`, async () => {
      const calls: Array<string> = [];
      const request = async (target: string) => {
        calls.push(target);
        return new Response(null, { status: 500 });
      };
      const exit = await run(
        makePreviewRegistryRetirementState(change(options(request)))
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(calls).toEqual([]);
    });
  }

  test("refuse a stage-wide delete and every other stack", async () => {
    const prepared = await created();
    const { sandbox, receipt } = prepared;
    const exit = await run(
      Effect.gen(function* () {
        const state = yield* makePreviewRegistryRetirementState({
          ...options(sandbox.request),
          generations: { [previewRegistryLogicalId]: receipt.generation },
        });
        const stage = registryOf(prNumber).environmentId;
        return {
          stack: yield* Effect.exit(
            state.deleteStack({
              stack: "DeskohubWorkspacePreviewRegistry",
              stage,
            })
          ),
          other: yield* Effect.exit(
            state.get({
              stack: previewEnvironmentState.stack,
              stage,
              fqn: previewRegistryLogicalId,
            })
          ),
          owns: yield* state.ownsRemoval(),
        };
      })
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    expect(Exit.isFailure(exit.value.stack)).toBe(true);
    expect(Exit.isFailure(exit.value.other)).toBe(true);
    expect(exit.value.owns).toBe(false);
    expect(
      stateChanges(prepared).filter(([, key]) => key !== leaseKey)
    ).toEqual([]);
    expect(rowText(sandbox)).toBeDefined();
  }, 30000);
});
