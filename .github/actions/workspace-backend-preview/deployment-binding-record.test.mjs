import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  bindingConfirmedFor,
  bindingFor,
  bindingIntentFor,
  boundFor,
  boundHead,
} from "./deployment-binding-journal.test-utils.mjs";
import {
  canonicalDeploymentBinding,
  decodeDeploymentBinding,
  deploymentBindingKey,
  deploymentBindingSchema,
  maxDeploymentBindingBytes,
  parseDeploymentBindingKey,
} from "./deployment-binding-record.mjs";
import { encode, sha } from "./drain-receipt.test-utils.mjs";
import { repositoryId } from "./target.mjs";

const desired = boundFor();
const environmentId = desired.environment_id;
const scopeOf = (phase, overrides = {}) => ({
  repositoryId: String(repositoryId),
  prNumber: desired.resources.pr_number,
  environmentId,
  headSha: boundHead,
  headRef: desired.branch.head_ref,
  phase,
  ...overrides,
});

describe("deployment binding record", () => {
  test("exposes its schema, size limit and key outside the migration prefix", () => {
    assert.equal(deploymentBindingSchema, "workspace-preview-runtime-binding/v2");
    assert.equal(maxDeploymentBindingBytes, 4096);
    assert.equal(
      deploymentBindingKey(environmentId, boundHead, "confirmed"),
      `preview-runtime-bindings/v1/${environmentId}/${boundHead}/confirmed.json`
    );
    assert.equal(parseDeploymentBindingKey(`preview-migrations/v1/${environmentId}/${boundHead}/intent.json`), undefined);
  });

  for (const phase of ["intent", "confirmed"]) {
    test(`canonicalizes a ${phase} bound to its whole scope and only that scope`, () => {
      const entry = bindingFor(desired, phase);
      assert.deepEqual(canonicalDeploymentBinding(entry, scopeOf(phase)), entry);
      // Without a pinned branch the record still names a requestable one.
      assert.deepEqual(canonicalDeploymentBinding(entry, scopeOf(phase, { headRef: undefined })), entry);
      assert.equal(
        canonicalDeploymentBinding(bindingFor(desired, phase, { head_ref: "main" }), scopeOf(phase, { headRef: undefined })),
        undefined
      );
      for (const overrides of [
        { repositoryId: "1" },
        { prNumber: "43" },
        { environmentId: boundFor(43).environment_id },
        { headSha: sha("a") },
        { headRef: "feat/other" },
        { phase: phase === "intent" ? "confirmed" : "intent" },
        { phase: Object(phase) },
        { headSha: undefined },
      ]) {
        assert.equal(canonicalDeploymentBinding(entry, scopeOf(phase, overrides)), undefined, JSON.stringify(overrides));
      }
      for (const scope of [undefined, null, "scope"]) assert.equal(canonicalDeploymentBinding(entry, scope), undefined);
    });

    test(`decodes only exactly the canonical bytes of a ${phase}`, () => {
      const entry = bindingFor(desired, phase);
      assert.deepEqual(decodeDeploymentBinding(encode(entry), scopeOf(phase)), entry);
      for (const bytes of [
        encode(entry, 1),
        new Uint8Array([...encode(entry), 0x0a]),
        new Uint8Array(0),
        encode({ ...entry, head_ref: "x".repeat(maxDeploymentBindingBytes) }),
        Array.from(encode(entry)),
      ]) {
        assert.equal(decodeDeploymentBinding(bytes, scopeOf(phase)), undefined);
      }
    });
  }

  test("refuses proxies and accessors without calling them", () => {
    const entry = bindingIntentFor(desired);
    let called = false;
    const trap = new Proxy({ ...entry }, { get: (target, name) => ((called = true), target[name]) });
    assert.equal(canonicalDeploymentBinding(trap, scopeOf("intent")), undefined);
    const getter = { ...entry };
    Object.defineProperty(getter, "secret_generation", { enumerable: true, get: () => ((called = true), "1") });
    assert.equal(canonicalDeploymentBinding(getter, scopeOf("intent")), undefined);
    assert.equal(called, false);
    assert.equal(canonicalDeploymentBinding(bindingConfirmedFor(desired), scopeOf("intent")), undefined);
  });
});
