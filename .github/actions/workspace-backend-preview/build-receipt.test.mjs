import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { deepFreeze } from "../../../packages/workspace-cloud-run/src/data-fields.mjs";
import {
  desiredPreviewEnvironment,
  previewEnvironmentId,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { prepareApprovalHandoff } from "./approval-handoff.mjs";
import { isolatedBuildInputs, prepareBuildHandoff, readBuildHandoff } from "./build-inputs.mjs";
import {
  buildReceiptKinds,
  buildReceiptSchema,
  maxBuildReceiptLength,
  prepareBuildReceipt,
  readBuildReceipt,
} from "./build-receipt.mjs";
import { createPreviewBuildController } from "./preview-build-controller.mjs";
import { protectedRun, setup } from "./provider-inventory.test-utils.mjs";

// Synthetic data only; no value here names a real run, credential or resource.
const repositoryId = "1015951989";
const workflowId = "424242";
const runId = "9000000001";
const runAttempt = "1";
const sha = (char) => char.repeat(40);
const digest = (char) => char.repeat(64);
const workflowSha = sha("b");
const headSha = sha("a");
const createdAt = "2026-12-01T10:00:00.123456Z";

const desiredFor = ({ pr = 12, head = headSha, headRef = `feat/pr-${pr}` } = {}) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: head,
    head_ref: headRef,
  });

const claimFor = ({ pr = 12, head = headSha, ...overrides } = {}) => ({
  repository_id: repositoryId,
  environment_id: previewEnvironmentId({ repositoryId, prNumber: pr }),
  pr_number: String(pr),
  workflow_id: workflowId,
  run_id: runId,
  run_attempt: runAttempt,
  workflow_sha: workflowSha,
  head_sha: head,
  ...overrides,
});

const approvalFor = ({ pr = 12, head = headSha, headRef = `feat/pr-${pr}`, ...overrides } = {}) => ({
  repository_id: repositoryId,
  pr_number: String(pr),
  head_sha: head,
  head_ref: headRef,
  vercel_deployment_id: `dpl_stub${pr}`,
  neon_project_id: "stub-project",
  neon_branch_id: `br-stub-${pr}`,
  ...overrides,
});

const repositoryIdentityFor = (overrides = {}) => ({
  generation: "1700000000000099",
  created: createdAt,
  ...overrides,
});

const initialReceiptFor = ({
  pr = 12,
  head = headSha,
  headRef = `feat/pr-${pr}`,
  claim = {},
  approval = {},
  repositoryIdentity = {},
  generation = "1700000000000001",
  ...overrides
} = {}) => ({
  claim: claimFor({ pr, head, ...claim }),
  generation,
  approval: approvalFor({ pr, head, headRef, ...approval }),
  repositoryIdentity: repositoryIdentityFor(repositoryIdentity),
  ...overrides,
});

const changedReceiptFor = ({
  pr = 12,
  head = headSha,
  headRef = `feat/pr-${pr}`,
  claim = {},
  approval = {},
  repositoryIdentity = {},
  generation = "1700000000000002",
  approvalGeneration = "1700000000000010",
  changeGeneration = "1700000000000020",
  changeDigest = digest("c"),
  serviceDigest = digest("d"),
  ...overrides
} = {}) => ({
  claim: claimFor({ pr, head, ...claim }),
  generation,
  approval: approvalFor({ pr, head, headRef, ...approval }),
  approvalGeneration,
  repositoryIdentity: repositoryIdentityFor(repositoryIdentity),
  changeGeneration,
  changeDigest,
  serviceDigest,
  ...overrides,
});

const claimedFor = (kind, options) => ({
  state: "claimed",
  receipt: kind === "changed" ? changedReceiptFor(options) : initialReceiptFor(options),
});

const scopeFor = (kind, { pr = 12, head = headSha, headRef = `feat/pr-${pr}`, ...overrides } = {}) => ({
  kind,
  workflowId,
  runId,
  runAttempt,
  workflowSha,
  desired: desiredFor({ pr, head, headRef }),
  ...overrides,
});

const reversed = (value) => Object.fromEntries(Object.entries(value).reverse());

const withoutKey = (base, key) => {
  const copy = { ...base };
  delete copy[key];
  return copy;
};

// Change one level of a trusted sample, keeping the rest of the claim
// intact. Include nested resource dictionaries and lists in the reader scope.
function visitRecords(value, check, replace = (next) => next, path = "root") {
  if (!value || typeof value !== "object") return;
  check(value, replace, path);
  for (const [key, child] of Object.entries(value)) {
    visitRecords(child, check, (next) => {
      const parent = Array.isArray(value) ? [...value] : { ...value };
      parent[key] = next;
      return replace(parent);
    }, path + "." + key);
  }
}

function checkPlainDataBoundary(sample, accept) {
  let reads = 0;
  const unexpected = () => { reads++; throw new Error("unexpected access"); };
  const traps = {
    get: unexpected, has: unexpected, getPrototypeOf: unexpected,
    ownKeys: unexpected, getOwnPropertyDescriptor: unexpected,
  };
  visitRecords(sample, (node, replace, path) => {
    const reject = (candidate, field) => assert.equal(accept(replace(candidate)), undefined, path + "." + field);
    reject(new Proxy(node, traps), "proxy");
    if (Array.isArray(node)) return;
    const [key] = Object.keys(node);
    const withProperty = (name, descriptor) => Object.defineProperty({ ...node }, name, descriptor);
    if (key) {
      reject(withProperty(key, { get: unexpected }), "getter");
      reject(withProperty(key, { set: unexpected }), "setter");
      reject(withProperty(key, { enumerable: false }), "hidden");
      reject(Object.assign(Object.create({ [key]: node[key] }), withoutKey(node, key)), "inherited");
    }
    reject(withProperty("extra", { value: "extra" }), "extra");
    for (const enumerable of [true, false]) {
      reject(withProperty(Symbol("extra"), { value: "extra", enumerable }), "symbol");
    }
    reject(Object.assign(Object.create(null), node), "prototype");
  });
  assert.equal(reads, 0);
}

// Any write to the console or the standard streams fails the test.
const quiet = { originals: [] };
beforeEach(() => {
  quiet.originals = [];
  quiet.count = 0;
  const fail = () => { quiet.count++; return true; };
  for (const [target, key] of [
    ...["log", "info", "warn", "error", "debug", "trace"].map((k) => [console, k]),
    [process.stdout, "write"],
    [process.stderr, "write"],
  ]) {
    quiet.originals.push([target, key, target[key]]);
    target[key] = fail;
  }
});
afterEach(() => {
  for (const [target, key, original] of quiet.originals) target[key] = original;
  assert.equal(quiet.count, 0, "build receipt handoff must not log");
});

describe("build receipt constants", () => {
  test("exports fixed versioned schema, kinds and length bound", () => {
    assert.equal(buildReceiptSchema, "workspace-preview-build-receipt/v1");
    assert.deepEqual(buildReceiptKinds, ["initial", "changed"]);
    assert.ok(Object.isFrozen(buildReceiptKinds));
    assert.equal(maxBuildReceiptLength, 4096);
  });
});

describe("prepareBuildReceipt", () => {
  for (const kind of ["initial", "changed"]) {
    test(`serializes a valid ${kind} claim result to one canonical ASCII JSON line without mutating input`, () => {
      const input = claimedFor(kind);
      const before = structuredClone(input);
      const output = prepareBuildReceipt(input, kind);
      assert.equal(typeof output, "string");
      assert.deepEqual(input, before);
      assert.equal(output, JSON.stringify({ schema: buildReceiptSchema, kind, receipt: before.receipt }));
      assert.match(output, /^[!-~]+$/);
      assert.ok(output.length <= maxBuildReceiptLength);
      assert.ok(!output.includes("\n"));
      assert.ok(!output.includes("\r"));
    });

    test(`is canonical regardless of input key order for ${kind} receipts`, () => {
      const canonical = claimedFor(kind);
      const shuffled = {
        receipt: reversed({
          ...canonical.receipt,
          claim: reversed(canonical.receipt.claim),
          approval: reversed(canonical.receipt.approval),
          repositoryIdentity: reversed(canonical.receipt.repositoryIdentity),
        }),
        state: "claimed",
      };
      assert.equal(prepareBuildReceipt(shuffled, kind), prepareBuildReceipt(canonical, kind));
    });
  }

  test("accepts whole-second and nanosecond UTC timestamps in repositoryIdentity.created", () => {
    for (const created of [
      "2026-12-01T10:00:00Z",
      "2026-12-01T10:00:00.1Z",
      "2026-12-01T10:00:00.123456789Z",
    ]) {
      const output = prepareBuildReceipt(
        claimedFor("initial", { repositoryIdentity: { created } }),
        "initial"
      );
      assert.equal(typeof output, "string", created);
    }
  });

  test("accepts deeply frozen claim results and maximally sized valid changed receipts within the length bound", () => {
    for (const kind of ["initial", "changed"]) {
      const frozen = deepFreeze(claimedFor(kind));
      assert.equal(prepareBuildReceipt(frozen, kind), prepareBuildReceipt(claimedFor(kind), kind));
    }
    const maxRef = `a${"b".repeat(199)}`;
    const maxGen = "9".repeat(20);
    const maxClaimed = claimedFor("changed", {
      pr: 999999999,
      headRef: maxRef,
      claim: { workflow_id: maxGen, run_id: maxGen },
      approval: {
        vercel_deployment_id: `dpl_${"x".repeat(64)}`,
        neon_project_id: `a${"b".repeat(98)}c`,
        neon_branch_id: `br-${"z".repeat(70)}`,
      },
      repositoryIdentity: { generation: maxGen, created: "2026-12-01T10:00:00.123456789Z" },
      generation: maxGen,
      approvalGeneration: maxGen,
      changeGeneration: maxGen,
    });
    const output = prepareBuildReceipt(maxClaimed, "changed");
    assert.equal(typeof output, "string");
    assert.ok(output.length <= maxBuildReceiptLength);
    assert.deepEqual(
      readBuildReceipt(
        output,
        deepFreeze(scopeFor("changed", { pr: 999999999, headRef: maxRef, workflowId: maxGen, runId: maxGen }))
      ),
      maxClaimed.receipt
    );
  });

  test("refuses every missing required claim field", () => {
    for (const kind of buildReceiptKinds) {
      visitRecords(claimedFor(kind), (node, replace, path) => {
        for (const key of Object.keys(node)) {
          assert.equal(prepareBuildReceipt(replace(withoutKey(node, key)), kind), undefined, path + "." + key);
        }
      });
    }
  });

  test("stays completely separate from build-inputs candidate handoff", () => {
    const claimed = claimedFor("initial");
    const output = prepareBuildReceipt(claimed, "initial");
    assert.equal(readBuildHandoff(output), undefined);

    const candidateHandoff = prepareBuildHandoff(
      isolatedBuildInputs(desiredFor(), claimed.receipt.generation)
    );
    assert.equal(typeof candidateHandoff, "string");
    assert.equal(readBuildReceipt(candidateHandoff, scopeFor("initial")), undefined);
  });

  test("refuses non-claimed results, bare receipts, missing/alias/mismatched and mixed kinds", () => {
    const initial = claimedFor("initial");
    const changed = claimedFor("changed");
    assert.equal(prepareBuildReceipt({ state: "refused", reason: "unauthorized" }, "initial"), undefined);
    assert.equal(prepareBuildReceipt({ state: "skipped", reason: "none" }, "initial"), undefined);
    assert.equal(prepareBuildReceipt(initial.receipt, "initial"), undefined);
    assert.equal(prepareBuildReceipt(changed.receipt, "changed"), undefined);

    // Missing, alias or legacy kind
    for (const badKind of [undefined, null, "", "first", "ordinary", "update", "change", "INITIAL", "v1", 1]) {
      assert.equal(prepareBuildReceipt(initial, badKind), undefined, String(badKind));
      assert.equal(prepareBuildReceipt(changed, badKind), undefined, String(badKind));
    }

    // Cross-kind mismatch
    assert.equal(prepareBuildReceipt(initial, "changed"), undefined);
    assert.equal(prepareBuildReceipt(changed, "initial"), undefined);

    // Mixed kinds: initial with any changed field
    for (const field of ["approvalGeneration", "changeGeneration", "changeDigest", "serviceDigest"]) {
      const mixed = {
        state: "claimed",
        receipt: { ...initial.receipt, [field]: changed.receipt[field] },
      };
      assert.equal(prepareBuildReceipt(mixed, "initial"), undefined, `initial+${field}`);
      assert.equal(prepareBuildReceipt(mixed, "changed"), undefined, `changed-partial-${field}`);
    }

    // Mixed kinds: changed missing any changed field
    for (const field of ["approvalGeneration", "changeGeneration", "changeDigest", "serviceDigest"]) {
      const partial = structuredClone(changed);
      delete partial.receipt[field];
      assert.equal(prepareBuildReceipt(partial, "changed"), undefined, `changed-${field}`);
      assert.equal(prepareBuildReceipt(partial, "initial"), undefined, `initial-from-partial-${field}`);
    }
  });

  test("refuses malformed nested fields and cross-field/PR mismatches", () => {
    const initial = claimedFor("initial");
    const changed = claimedFor("changed");
    const badInitialCases = {
      nullInput: null,
      undefinedInput: undefined,
      stringInput: "claimed",
      arrayInput: [initial],
      extraTop: { ...initial, extra: "1" },
      extraReceipt: { state: "claimed", receipt: { ...initial.receipt, extra: "1" } },
      extraClaim: { state: "claimed", receipt: { ...initial.receipt, claim: { ...initial.receipt.claim, extra: "1" } } },
      extraApproval: { state: "claimed", receipt: { ...initial.receipt, approval: { ...initial.receipt.approval, extra: "1" } } },
      extraRepo: { state: "claimed", receipt: { ...initial.receipt, repositoryIdentity: { ...initial.receipt.repositoryIdentity, extra: "1" } } },
      foreignRepo: claimedFor("initial", { claim: { repository_id: "9999" }, approval: { repository_id: "9999" } }),
      mismatchedRepo: claimedFor("initial", { approval: { repository_id: "9999" } }),
      mismatchedEnvId: claimedFor("initial", {
        claim: { environment_id: previewEnvironmentId({ repositoryId, prNumber: 13 }) },
      }),
      mismatchedPr: claimedFor("initial", { approval: { pr_number: "13" } }),
      numericPr: claimedFor("initial", { claim: { pr_number: 12 } }),
      zeroPr: claimedFor("initial", { claim: { pr_number: "0" }, approval: { pr_number: "0" } }),
      leadingZeroPr: claimedFor("initial", { claim: { pr_number: "012" }, approval: { pr_number: "012" } }),
      mismatchedHead: claimedFor("initial", { approval: { head_sha: sha("e") } }),
      sameWorkflowAndHead: claimedFor("initial", { claim: { workflow_sha: headSha } }),
      upperWorkflowSha: claimedFor("initial", { claim: { workflow_sha: workflowSha.toUpperCase() } }),
      shortHeadSha: claimedFor("initial", { claim: { head_sha: "a".repeat(39) }, approval: { head_sha: "a".repeat(39) } }),
      attemptTwo: claimedFor("initial", { claim: { run_attempt: "2" } }),
      numericAttempt: claimedFor("initial", { claim: { run_attempt: 1 } }),
      zeroWorkflowId: claimedFor("initial", { claim: { workflow_id: "0" } }),
      leadingZeroRunId: claimedFor("initial", { claim: { run_id: "09000000001" } }),
      overlongRunId: claimedFor("initial", { claim: { run_id: "1".repeat(21) } }),
      zeroGeneration: claimedFor("initial", { generation: "0" }),
      numericGeneration: claimedFor("initial", { generation: 1700000000000001 }),
      reservedMainRef: claimedFor("initial", { approval: { head_ref: "main" } }),
      reservedNightlyRef: claimedFor("initial", { approval: { head_ref: "e2e/nightly" } }),
      dependabotRef: claimedFor("initial", { approval: { head_ref: "dependabot/npm_and_yarn/foo" } }),
      refsPrefixRef: claimedFor("initial", { approval: { head_ref: "refs/heads/feat/pr-12" } }),
      newlineRef: claimedFor("initial", { approval: { head_ref: "feat/pr-12\nrun=1" } }),
      spaceRef: claimedFor("initial", { approval: { head_ref: "feat/pr 12" } }),
      badDeployment: claimedFor("initial", { approval: { vercel_deployment_id: "bad_123" } }),
      badNeonProject: claimedFor("initial", { approval: { neon_project_id: "BAD_PROJECT" } }),
      badNeonBranch: claimedFor("initial", { approval: { neon_branch_id: "main" } }),
      badRepoGen: claimedFor("initial", { repositoryIdentity: { generation: "0" } }),
      numericRepoGen: claimedFor("initial", { repositoryIdentity: { generation: 1 } }),
      impossibleDate: claimedFor("initial", { repositoryIdentity: { created: "2026-02-30T10:00:00Z" } }),
      offsetDate: claimedFor("initial", { repositoryIdentity: { created: "2026-12-01T10:00:00+00:00" } }),
      tooManyFractionDigits: claimedFor("initial", { repositoryIdentity: { created: "2026-12-01T10:00:00.1234567890Z" } }),
    };
    for (const [name, input] of Object.entries(badInitialCases)) {
      assert.equal(prepareBuildReceipt(input, "initial"), undefined, name);
    }

    const badChangedCases = {
      badApprovalGen: claimedFor("changed", { approvalGeneration: "0" }),
      numericApprovalGen: claimedFor("changed", { approvalGeneration: 10 }),
      badChangeGen: claimedFor("changed", { changeGeneration: "01" }),
      prefixedChangeDigest: claimedFor("changed", { changeDigest: `sha256:${digest("c")}` }),
      upperChangeDigest: claimedFor("changed", { changeDigest: digest("c").toUpperCase() }),
      shortChangeDigest: claimedFor("changed", { changeDigest: "c".repeat(63) }),
      prefixedServiceDigest: claimedFor("changed", { serviceDigest: `sha256:${digest("d")}` }),
      upperServiceDigest: claimedFor("changed", { serviceDigest: digest("d").toUpperCase() }),
      longServiceDigest: claimedFor("changed", { serviceDigest: "d".repeat(65) }),
      extraChangedKey: { state: "claimed", receipt: { ...changed.receipt, extra: "1" } },
    };
    for (const [name, input] of Object.entries(badChangedCases)) {
      assert.equal(prepareBuildReceipt(input, "changed"), undefined, name);
    }
  });

  test("reads only plain data from a claim without invoking accessors or proxy traps", () => {
    for (const kind of buildReceiptKinds) {
      checkPlainDataBoundary(claimedFor(kind), (input) => prepareBuildReceipt(input, kind));
    }
  });
});

describe("readBuildReceipt", () => {
  for (const kind of ["initial", "changed"]) {
    test(`decodes a canonical ${kind} handoff into a fresh deeply-frozen receipt for the exact scope`, () => {
      const claimed = claimedFor(kind);
      const output = prepareBuildReceipt(claimed, kind);
      const scope = scopeFor(kind);
      const scopeBefore = structuredClone(scope);

      const first = readBuildReceipt(output, scope);
      const second = readBuildReceipt(output, scope);
      assert.deepEqual(scope, scopeBefore);
      assert.ok(first && second);
      assert.deepEqual(first, claimed.receipt);
      assert.notEqual(first, second);
      assert.notEqual(first.claim, second.claim);
      assert.notEqual(first.approval, second.approval);
      assert.notEqual(first.repositoryIdentity, second.repositoryIdentity);
      assert.equal(Object.hasOwn(first, "schema"), false);
      assert.equal(Object.hasOwn(first, "kind"), false);
      assert.equal(Object.hasOwn(first, "state"), false);

      // Deeply immutable
      assert.ok(Object.isFrozen(first));
      assert.ok(Object.isFrozen(first.claim));
      assert.ok(Object.isFrozen(first.approval));
      assert.ok(Object.isFrozen(first.repositoryIdentity));
      assert.throws(() => {
        first.generation = "999";
      }, TypeError);
      assert.throws(() => {
        first.claim.run_id = "999";
      }, TypeError);
    });
  }

  test("rejects wrong kind, workflowId, runId, runAttempt, workflowSha, desired environment, head or branch", () => {
    for (const kind of ["initial", "changed"]) {
      const otherKind = kind === "initial" ? "changed" : "initial";
      const output = prepareBuildReceipt(claimedFor(kind), kind);
      const valid = scopeFor(kind);

      const wrongScopes = {
        otherKind: { ...valid, kind: otherKind },
        aliasKind: { ...valid, kind: "update" },
        missingKind: (() => {
          const s = { ...valid };
          delete s.kind;
          return s;
        })(),
        otherWorkflowId: { ...valid, workflowId: "424243" },
        invalidWorkflowId: { ...valid, workflowId: "0" },
        otherRunId: { ...valid, runId: "9000000002" },
        numericRunId: { ...valid, runId: Number(runId) },
        attemptTwo: { ...valid, runAttempt: "2" },
        numericAttempt: { ...valid, runAttempt: 1 },
        otherWorkflowSha: { ...valid, workflowSha: sha("e") },
        workflowEqualsHead: { ...valid, workflowSha: headSha },
        otherPr: { ...valid, desired: desiredFor({ pr: 13 }) },
        otherHead: { ...valid, desired: desiredFor({ head: sha("e") }) },
        otherBranch: { ...valid, desired: desiredFor({ headRef: "feat/other" }) },
        dependabotDesired: { ...valid, desired: desiredFor({ headRef: "dependabot/npm/x" }) },
        tamperedDesired: {
          ...valid,
          desired: { ...desiredFor(), environment_id: previewEnvironmentId({ repositoryId, prNumber: 13 }) },
        },
        extraScopeKey: { ...valid, extra: "1" },
        aliasScopeKey: { ...valid, headSha },
        tokenInScope: { ...valid, token: "stub-token" },
      };

      for (const [name, scope] of Object.entries(wrongScopes)) {
        assert.equal(readBuildReceipt(output, scope), undefined, `${kind}:${name}`);
      }
      for (const key of Object.keys(valid)) {
        assert.equal(readBuildReceipt(output, withoutKey(valid, key)), undefined, `${kind}:missing-${key}`);
      }
    }
  });

  test("reads only plain data from the expected job and deployment", () => {
    for (const kind of buildReceiptKinds) {
      const output = prepareBuildReceipt(claimedFor(kind), kind);
      checkPlainDataBoundary(scopeFor(kind), (scope) => readBuildReceipt(output, scope));
    }
  });

  test("rejects malformed, legacy, mixed, duplicate, reordered, whitespace, escaped, non-ASCII and overlong lines", () => {
    for (const kind of ["initial", "changed"]) {
      const claimed = claimedFor(kind);
      const output = prepareBuildReceipt(claimed, kind);
      const scope = scopeFor(kind);
      const envelope = JSON.parse(output);

      const approvalOutput = prepareApprovalHandoff({
        claim: claimed.receipt.claim,
        generation: "1700000000000001",
        approval: claimed.receipt.approval,
      }).output;
      const otherPrOutput = prepareBuildReceipt(claimedFor(kind, { pr: 13 }), kind);
      const mixedReceipt =
        kind === "initial"
          ? { ...claimed.receipt, changeGeneration: "1700000000000020" }
          : withoutKey(claimed.receipt, "serviceDigest");

      const cases = {
        undefinedValue: undefined,
        nullValue: null,
        numberValue: 1,
        objectValue: envelope,
        arrayValue: [output],
        boxedString: new String(output),
        bytesValue: new TextEncoder().encode(output),
        empty: "",
        truncated: output.slice(0, -1),
        notJson: `x${output}`,
        jsonNull: "null",
        jsonArray: JSON.stringify([buildReceiptSchema, kind, claimed.receipt]),
        rawReceipt: JSON.stringify(claimed.receipt),
        claimedWrapper: JSON.stringify(claimed),
        approvalHandoff: approvalOutput,
        otherPrOutput,
        legacySchemaV0: JSON.stringify({ ...envelope, schema: "workspace-preview-build-receipt/v0" }),
        futureSchemaV2: JSON.stringify({ ...envelope, schema: "workspace-preview-build-receipt/v2" }),
        buildRecordSchema: JSON.stringify({ ...envelope, schema: "workspace-preview-build/v1" }),
        missingSchema: JSON.stringify({ kind, receipt: claimed.receipt }),
        missingKind: JSON.stringify({ schema: buildReceiptSchema, receipt: claimed.receipt }),
        missingReceipt: JSON.stringify({ schema: buildReceiptSchema, kind }),
        aliasKindEnvelope: JSON.stringify({ ...envelope, kind: "update" }),
        mixedKindReceipt: JSON.stringify({ ...envelope, receipt: mixedReceipt }),
        tamperedGeneration: JSON.stringify({ ...envelope, receipt: { ...claimed.receipt, generation: "0" } }),
        tamperedDate: JSON.stringify({
          ...envelope,
          receipt: {
            ...claimed.receipt,
            repositoryIdentity: { ...claimed.receipt.repositoryIdentity, created: "2026-02-30T10:00:00Z" },
          },
        }),
        extraEnvelopeKey: JSON.stringify({ ...envelope, extra: "1" }),
        protoKey: `{"__proto__":{},"schema":"${buildReceiptSchema}","kind":"${kind}","receipt":${JSON.stringify(claimed.receipt)}}`,
        reorderedEnvelope: JSON.stringify({ kind, schema: buildReceiptSchema, receipt: claimed.receipt }),
        reorderedReceipt: JSON.stringify({ ...envelope, receipt: reversed(claimed.receipt) }),
        reorderedClaim: JSON.stringify({
          ...envelope,
          receipt: { ...claimed.receipt, claim: reversed(claimed.receipt.claim) },
        }),
        reorderedApproval: JSON.stringify({
          ...envelope,
          receipt: { ...claimed.receipt, approval: reversed(claimed.receipt.approval) },
        }),
        reorderedRepository: JSON.stringify({
          ...envelope,
          receipt: { ...claimed.receipt, repositoryIdentity: reversed(claimed.receipt.repositoryIdentity) },
        }),
        duplicateEnvelopeKey: output.replace(`"schema":"${buildReceiptSchema}",`, `"schema":"${buildReceiptSchema}","schema":"${buildReceiptSchema}",`),
        duplicateReceiptKey: output.replace(`"generation":"${claimed.receipt.generation}"`, `"generation":"1","generation":"${claimed.receipt.generation}"`),
        duplicateClaimKey: output.replace(`"run_id":"${runId}"`, `"run_id":"1","run_id":"${runId}"`),
        duplicateApprovalKey: output.replace(`"head_ref":"feat/pr-12"`, `"head_ref":"feat/other","head_ref":"feat/pr-12"`),
        duplicateRepoKey: output.replace(`"created":"${createdAt}"`, `"created":"2026-12-01T00:00:00Z","created":"${createdAt}"`),
        prettyPrinted: JSON.stringify(envelope, null, 2),
        internalSpace: output.replace(":", ": "),
        leadingSpace: ` ${output}`,
        trailingSpace: `${output} `,
        trailingNewline: `${output}\n`,
        carriageReturn: `${output}\r`,
        embeddedNewline: output.replace(",", ",\n"),
        unicodeLineSep: `${output}\u2028`,
        utf8Bom: `\ufeff${output}`,
        escapedKey: output.replace('"schema"', '"sch\\u0065ma"'),
        escapedValue: output.replace(`"${kind}"`, `"${kind.slice(0, -1)}\\u00${kind.charCodeAt(kind.length - 1).toString(16)}"`),
        nonAscii: output.replace("feat/pr-12", "feat/pr-1é"),
        overlong: output + " ".repeat(maxBuildReceiptLength),
        justOverLimit: "a".repeat(maxBuildReceiptLength + 1),
      };

      for (const [name, candidate] of Object.entries(cases)) {
        assert.equal(readBuildReceipt(candidate, scope), undefined, `${kind}:${name}`);
      }
    }
  });

  test("never throws on hostile inputs", () => {
    const output = prepareBuildReceipt(claimedFor("initial"), "initial");
    const scope = scopeFor("initial");
    const hostile = {
      toString() {
        throw new Error("boom");
      },
      valueOf() {
        throw new Error("boom");
      },
    };
    const throwingProxy = new Proxy(
      {},
      {
        get() {
          throw new Error("boom");
        },
        getPrototypeOf() {
          throw new Error("boom");
        },
        ownKeys() {
          throw new Error("boom");
        },
      }
    );
    assert.equal(prepareBuildReceipt(hostile, "initial"), undefined);
    assert.equal(prepareBuildReceipt(throwingProxy, "initial"), undefined);
    assert.equal(prepareBuildReceipt(claimedFor("initial"), hostile), undefined);
    assert.equal(readBuildReceipt(hostile, scope), undefined);
    assert.equal(readBuildReceipt(throwingProxy, scope), undefined);
    assert.equal(readBuildReceipt(output, hostile), undefined);
    assert.equal(readBuildReceipt(output, throwingProxy), undefined);
  });
});

describe("real initial controller handoff boundary", () => {
  test("serializes a real controller.claim() result for a fresh controller and still requires live authority checks", async () => {
    const suite = setup();
    const candidate = suite.add(1, sha("a"), null);
    const { options, lease } = protectedRun(suite, candidate);

    const claimController = createPreviewBuildController(options);
    const claimed = await claimController.claim();
    assert.equal(claimed.state, "claimed", claimed.reason);

    const output = prepareBuildReceipt(claimed, "initial");
    assert.equal(typeof output, "string");
    assert.match(output, /^[!-~]+$/);
    assert.ok(output.length <= maxBuildReceiptLength);
    // Must not carry credentials or private tokens.
    assert.ok(!output.includes("stub-"));

    const scope = {
      kind: "initial",
      workflowId: options.workflowId,
      runId: options.env.GITHUB_RUN_ID,
      runAttempt: options.env.GITHUB_RUN_ATTEMPT,
      workflowSha: options.env.GITHUB_WORKFLOW_SHA,
      desired: options.requested.environment,
    };

    const receipt = readBuildReceipt(output, scope);
    assert.deepEqual(receipt, claimed.receipt);
    assert.ok(Object.isFrozen(receipt));

    // A fresh controller instance accepts the decoded receipt only when live authority holds.
    const freshController = createPreviewBuildController(options);
    const verified = await freshController.beforeBuild(receipt);
    assert.equal(verified.state, "verified", verified.reason);
    assert.equal(
      verified.output,
      `workspace-preview-pr-1-${sha("a")}-1-${claimed.receipt.generation}`
    );

    // A structurally valid handoff is never authority: losing the lease still refuses beforeBuild.
    lease.acquired = false;
    assert.deepEqual(readBuildReceipt(output, scope), claimed.receipt);
    const refused = await freshController.beforeBuild(receipt);
    assert.equal(refused.state, "refused");
  });
});
