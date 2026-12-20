import { expect, test } from "bun:test";
import { sha256Hex } from "@deskohub/workspace-cloud-run/sha256";
import * as Redacted from "effect/Redacted";

const { publishedRecordWorld, bindingsFor } = await import(
  new URL("./verify-published-record.test-utils.mjs", import.meta.url).href
);
const { verifyPublishedRecord } = await import(
  new URL("./verify-published-record.mjs", import.meta.url).href
);
const blocked = { state: "unknown", reason: "deployment-binding-unverified" };

type Row = Record<string, string>;
type World = Awaited<ReturnType<typeof publishedRecordWorld>>;
type Call = { method: string; url: string; ledger: boolean };

test("verify the settled frontend record across unrelated approval ledger moves without writing", async () => {
  const world = await publishedRecordWorld();
  const { input, first, frontend, sample, prepared, admitted, current, calls } =
    world;
  const before = world.writes();
  const result = await verifyPublishedRecord(input);
  expect(result).toEqual({
    state: "record-verified",
    stage: await first.inspect([frontend]),
    binding_digest: sha256Hex(sample.record),
    version: "1",
  });
  expect(Object.isFrozen(result)).toBe(true);
  expect(result.binding_digest).toBe(prepared.binding_digest);
  expect(result.stage).toEqual(admitted.stage);
  expect(world.writes()).toEqual(before);
  expect(before.unsafe).toBe(0);
  // The original ledger generation differs, so its history was read.
  expect(
    calls.some(
      ({ ledger, url }: Call) => ledger && url.includes("versions=true")
    )
  ).toBe(true);
  // The current run's decision never receives the original installer's identity.
  // Before the proof, during its readback and after it.
  expect(current.calls).toHaveLength(3);
  for (const args of current.calls) expect(args).toEqual([]);
  expect(JSON.stringify(result)).not.toMatch(
    /https:|synthetic-|secretmanager.googleapis|payload|accessToken|Bearer/
  );
  expect(await verifyPublishedRecord(input)).toEqual(result);
  expect(world.writes()).toEqual(before);
}, 90000);

test("accept an unmoved ledger at the original generation", async () => {
  const world = await publishedRecordWorld({ history: () => [] });
  expect(world.input.approvalGeneration).toBe(world.original.generation);
  const before = world.writes();
  expect((await verifyPublishedRecord(world.input)).state).toBe(
    "record-verified"
  );
  expect(world.writes()).toEqual(before);
}, 90000);

const ledgers = {
  missing: (_approval, sibling) => [[sibling]],
  replaced: (approval, sibling) => [
    [sibling, { ...approval, neon_branch_id: "br-replacement" }],
  ],
  restored: (approval, sibling) => [[sibling], [sibling, approval]],
  "replaced then restored": (approval, sibling) => [
    [{ ...approval, head_sha: "e".repeat(40) }, sibling],
    [approval, sibling],
  ],
} satisfies Record<string, (approval: Row, sibling: Row) => Row[][]>;
for (const [name, history] of Object.entries(ledgers))
  test(`refuse a ${name} approval row between the original and current ledger`, async () => {
    const world = await publishedRecordWorld({ history });
    const before = world.writes();
    expect(await verifyPublishedRecord(world.input)).toEqual(blocked);
    expect(world.writes()).toEqual(before);
  }, 90000);

test("refuse a current ledger generation that is no longer live or unknown", async () => {
  const world = await publishedRecordWorld();
  const { input, ledger } = world;
  const middle = ledger.storage.versions[1].generation;
  for (const approvalGeneration of [middle, "98765"])
    expect(
      await verifyPublishedRecord({ ...input, approvalGeneration })
    ).toEqual(blocked);
  expect((await verifyPublishedRecord(input)).state).toBe("record-verified");
  // The ledger moved again after the caller's reading.
  ledger.storage.put(ledger.storage.versions.at(-1).bytes);
  expect(await verifyPublishedRecord(input)).toEqual(blocked);
}, 90000);

test("refuse a deployment whose frontend phase has not settled", async () => {
  const world = await publishedRecordWorld({ admit: false });
  const before = world.writes();
  expect(await verifyPublishedRecord(world.input)).toEqual(blocked);
  expect(world.writes()).toEqual(before);
}, 90000);

test("refuse while an outgoing deployment still shares the record stage, and for the old deployment", async () => {
  const world = await publishedRecordWorld({ previous: true });
  const { input, sample } = world;
  expect(await verifyPublishedRecord(input)).toEqual(blocked);
  const old = bindingsFor(
    sample.input.bindings,
    input.desired,
    "dpl_PreviousRecord"
  );
  expect(await verifyPublishedRecord({ ...input, bindings: old })).toEqual(
    blocked
  );
}, 120000);

test("refuse foreign deployments, other PRs and mutated inputs", async () => {
  const world = await publishedRecordWorld();
  const { input, other, sample } = world;
  const foreign = bindingsFor(
    sample.input.bindings,
    input.desired,
    "dpl_Foreign"
  );
  for (const invalid of [
    { ...input, bindings: foreign },
    { ...input, desired: other.desired },
    { ...input, deploymentOrigin: "https://workspace-pr1-other.vercel.app" },
    {
      ...input,
      bindings: {
        ...input.bindings,
        database: { ...input.bindings.database, version: "2" },
      },
    },
    {
      ...input,
      bindings: {
        ...input.bindings,
        approval: { ...input.bindings.approval, neon_branch_id: "br-other" },
      },
    },
    {
      ...input,
      bindings: {
        ...input.bindings,
        callback: { originDigest: "0".repeat(64) },
      },
    },
  ])
    expect(await verifyPublishedRecord(invalid)).toEqual(blocked);
  expect((await verifyPublishedRecord(input)).state).toBe("record-verified");
}, 120000);

test("refuse caller-selected claims, targets, authority and malformed readers before any read", async () => {
  const world = await publishedRecordWorld();
  const { input, calls, current, sample } = world;
  const { sandboxAccessToken, bindingJournalToken, approvalAccessToken } =
    input;
  const { approvalGeneration: _generation, ...partial } = input;
  const invalid: unknown[] = [
    undefined,
    null,
    [],
    partial,
    { ...input, claim: sample.input.claim },
    { ...input, deployments: [world.frontend] },
    { ...input, stage: world.admitted.stage },
    { ...input, owned: async () => true },
    { ...input, authorize: async () => true },
    { ...input, versionAccessToken: "synthetic-version-adder" },
    { ...input, phase: "frontend" },
    { ...input, target: { deploymentId: world.first.id } },
    { ...input, approvalGeneration: 170 },
    { ...input, approvalGeneration: "" },
    { ...input, approvalGeneration: "-1" },
    { ...input, approvalGeneration: "1e3" },
    { ...input, request: undefined },
    { ...input, stillCurrent: true },
    { ...input, desired: "environment" },
    { ...input, bindings: Object.create(input.bindings) },
    { ...input, sandboxAccessToken: bindingJournalToken },
    { ...input, approvalAccessToken: sandboxAccessToken },
    { ...input, bindingJournalToken: approvalAccessToken },
    { ...input, approvalAccessToken: Redacted.make(approvalAccessToken) },
    { ...input, sandboxAccessToken: Redacted.make(sandboxAccessToken) },
    { ...input, bindingJournalToken: new String(bindingJournalToken) },
    { ...input, approvalAccessToken: "" },
    Object.create(input),
    new Proxy({ ...input }, {}),
    Object.defineProperty({ ...input }, "bindings", {
      enumerable: true,
      get() {
        throw new Error("never");
      },
    }),
    Object.assign(Object.create(null), input),
    { ...input, [Symbol("hidden")]: true },
  ];
  for (const value of invalid)
    expect(await verifyPublishedRecord(value)).toEqual(blocked);
  expect(calls).toEqual([]);
  expect(current.calls).toEqual([]);
}, 90000);

test("capture the input before the first await", async () => {
  const world = await publishedRecordWorld();
  const input = {
    ...world.input,
    bindings: structuredClone(world.input.bindings),
    desired: structuredClone(world.input.desired),
  };
  const run = verifyPublishedRecord(input);
  input.bindings.approval.vercel_deployment_id = "dpl_Foreign";
  input.desired.version.head_sha = "e".repeat(40);
  input.approvalGeneration = "1";
  input.stillCurrent = async () => false;
  input.request = async () => {
    throw new Error("changed");
  };
  expect((await run).state).toBe("record-verified");
}, 90000);

test("require a fresh literal true from the current run before, during and after the proof", async () => {
  const world = await publishedRecordWorld();
  const { input, current } = world;
  expect((await verifyPublishedRecord(input)).state).toBe("record-verified");
  const decisions = current.calls.length;
  expect(decisions).toBeGreaterThanOrEqual(3);
  const before = world.writes();
  for (let stale = 1; stale <= decisions; stale++) {
    for (const answer of [false, "true", 1, undefined, "throw"]) {
      current.calls.splice(0);
      current.decide = (count: number) => {
        if (count !== stale) return true;
        if (answer === "throw") throw new Error("decision unavailable");
        return answer;
      };
      expect(await verifyPublishedRecord(input)).toEqual(blocked);
      expect(current.calls.length).toBe(stale);
    }
  }
  current.calls.splice(0);
  current.decide = () => false;
  const reads = world.calls.length;
  expect(await verifyPublishedRecord(input)).toEqual(blocked);
  expect(world.calls.length).toBe(reads);
  expect(world.writes()).toEqual(before);
}, 120000);

const drifts = {
  "intent claim": ({ sample }) =>
    sample.alter("intent", { workflow_sha: "a".repeat(40) }),
  "intent approval": ({ sample }) =>
    sample.alter("intent", { approval_generation: "439881" }),
  "confirmed journal": ({ sample }) =>
    sample.alter("confirmed", { version_digest: "0".repeat(64) }),
  "missing intent": ({ sample }) => {
    sample.at("intent").live = undefined;
  },
  "missing confirmation": ({ sample }) => {
    sample.at("confirmed").live = undefined;
  },
  "replaced intent": ({ sample }) => {
    sample
      .at("intent")
      .noncurrent.push({ ...sample.at("intent").live, generation: "1" });
  },
  version: ({ sample }) => {
    sample.provider.versions[0].etag = '"changed"';
  },
  "original row": ({ history }) => {
    history.original = undefined;
  },
  container: ({ mock, identity }) => {
    mock.sandbox.secrets.get(identity.name).secret.live.createTime =
      "2026-02-01T04:00:00Z";
  },
  policy: ({ mock, identity }) => {
    mock.sandbox.secrets.get(identity.name).accessPolicy.etag = "YWJjZA==";
  },
  "record row": ({ first }) => {
    const [key, row] = first
      .records()
      .find(
        ([name]: [string]) =>
          name.endsWith(".json") && !name.includes("__lease__")
      );
    first.rows.set(key, { ...row, generation: "548396" });
  },
  ledger: ({ ledger, sample }) => {
    ledger.storage.put(
      ledger.storage.versions
        .at(-1)
        .bytes.replace(
          sample.input.bindings.approval.neon_branch_id,
          "br-moved"
        )
    );
  },
} satisfies Record<string, (world: World) => void>;
// Readers legitimately change the live policy and row generations, so a
// fresh stage reads them as they are. Only a change during the proof drifts.
const live = new Set(["policy", "record row"]);
for (const [name, drift] of Object.entries(drifts)) {
  if (!live.has(name))
    test(`refuse ${name} drift before the proof`, async () => {
      const world = await publishedRecordWorld();
      drift(world);
      const before = world.writes();
      expect(await verifyPublishedRecord(world.input)).toEqual(blocked);
      expect(world.writes()).toEqual(before);
    }, 90000);
  test(`refuse ${name} drift during the proof's readback`, async () => {
    const world = await publishedRecordWorld();
    const { current } = world;
    let drifted = false;
    // The decision during the readback is the only one between the first
    // and the last; drift right before answering it.
    current.decide = (count: number) => {
      if (count === 2) {
        drift(world);
        drifted = true;
      }
      return true;
    };
    expect(await verifyPublishedRecord(world.input)).toEqual(blocked);
    expect(drifted).toBe(true);
  }, 90000);
}

test("refuse when any read throws", async () => {
  const world = await publishedRecordWorld();
  const { input, current } = world;
  expect((await verifyPublishedRecord(input)).state).toBe("record-verified");
  const reads = world.calls.length;
  for (let failing = 1; failing <= reads; failing += 3) {
    let count = 0;
    current.request = async () => {
      if (++count === failing) throw new Error("unavailable");
    };
    expect(await verifyPublishedRecord(input)).toEqual(blocked);
  }
  current.request = undefined;
  expect((await verifyPublishedRecord(input)).state).toBe("record-verified");
}, 180000);
