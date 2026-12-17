import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { previewEnvironmentId } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { WORKSPACE_E2E_FLOW_IDS } from "../workspace-e2e-flows/flows.mjs";
import { maxPreviewCoverageRuns, planPreviewCoverage } from "./preview-flow-coverage.mjs";
import { repositoryId } from "./target.mjs";

// Synthetic targets only; nothing here names a real deployment or run.
const targetFor = (change = {}) => {
  const pr = change.pr_number ?? "41";
  return {
    environment_id: previewEnvironmentId({ repositoryId, prNumber: pr }),
    pr_number: pr,
    head_sha: "a".repeat(40),
    deployment_id: "dpl_Synthetic41",
    generation: "b".repeat(64),
    ...change,
  };
};
const target = targetFor();

let nextRunId = 9000;
const run = (change = {}) => ({
  target: targetFor(),
  run_id: String((nextRunId += 1)),
  run_attempt: "1",
  flows: "payments,admin",
  state: "passed",
  ...change,
});

const plan = (change = {}) => planPreviewCoverage({ target, flows: "payments,admin", runs: [], ...change });

const unknown = { state: "unknown" };

describe("planPreviewCoverage", () => {
  test("reports missing flows when no run exists", () => {
    assert.deepEqual(plan(), { state: "missing", flows: "payments,admin" });
    assert.deepEqual(plan({ flows: "all" }), { state: "missing", flows: "all" });
  });

  test("covers flows passed by one or several runs", () => {
    assert.deepEqual(plan({ runs: [run()] }), { state: "covered" });
    assert.deepEqual(
      plan({ runs: [run({ flows: "admin" }), run({ flows: "payments" })] }),
      { state: "covered" }
    );
    assert.deepEqual(plan({ flows: "admin", runs: [run({ flows: "all" })] }), { state: "covered" });
    assert.deepEqual(plan({ flows: "all", runs: [run({ flows: "all" })] }), { state: "covered" });
  });

  test("lists only the flows an added request still lacks", () => {
    assert.deepEqual(
      plan({ flows: "payments,discounts,admin,webkit", runs: [run()] }),
      { state: "missing", flows: "discounts,webkit" }
    );
    const allButWebkit = WORKSPACE_E2E_FLOW_IDS.filter((id) => id !== "webkit").join(",");
    assert.deepEqual(
      plan({ flows: "all", runs: [run({ flows: allButWebkit })] }),
      { state: "missing", flows: "webkit" }
    );
  });

  test("a removed flow no longer matters, even when it failed", () => {
    assert.deepEqual(
      plan({ flows: "admin", runs: [run({ flows: "payments", state: "failed" }), run({ flows: "admin" })] }),
      { state: "covered" }
    );
  });

  test("none is preview only whatever ran before", () => {
    assert.deepEqual(plan({ flows: "none" }), { state: "preview-only" });
    for (const state of ["passed", "failed", "running", "superseded"]) {
      assert.deepEqual(plan({ flows: "none", runs: [run({ state })] }), { state: "preview-only" });
    }
  });

  test("a running matching run means waiting, whatever else ran", () => {
    assert.deepEqual(plan({ runs: [run({ state: "running" })] }), { state: "wait" });
    assert.deepEqual(
      plan({ runs: [run(), run({ flows: "webkit", state: "running" }), run({ state: "failed" })] }),
      { state: "wait" }
    );
  });

  test("the newest decided evidence of each flow wins", () => {
    assert.deepEqual(
      plan({ runs: [run({ flows: "payments", state: "failed" }), run()] }),
      { state: "rerun-required", flows: "payments" }
    );
    assert.deepEqual(plan({ runs: [run(), run({ state: "failed" })] }), { state: "covered" });
    assert.deepEqual(
      plan({ flows: "all", runs: [run({ flows: "all", state: "failed" })] }),
      { state: "rerun-required", flows: "all" }
    );
  });

  test("a failure asks for a rerun of only the failed flows, never more", () => {
    assert.deepEqual(
      plan({ flows: "payments,discounts,admin", runs: [run({ flows: "admin", state: "failed" })] }),
      { state: "rerun-required", flows: "admin" }
    );
  });

  test("retries count as the latest attempt the caller observed", () => {
    assert.deepEqual(plan({ runs: [run({ run_attempt: "3" })] }), { state: "covered" });
    assert.deepEqual(
      plan({ runs: [run({ run_attempt: "2", state: "failed" })] }),
      { state: "rerun-required", flows: "payments,admin" }
    );
  });

  test("superseded evidence never counts, including over older evidence", () => {
    assert.deepEqual(plan({ runs: [run({ state: "superseded" })] }), { state: "missing", flows: "payments,admin" });
    assert.deepEqual(plan({ runs: [run({ state: "superseded" }), run()] }), { state: "covered" });
    assert.deepEqual(
      plan({ runs: [run({ state: "superseded" }), run({ state: "failed" })] }),
      { state: "rerun-required", flows: "payments,admin" }
    );
  });

  test("ignores evidence of other valid targets, including same-head siblings", () => {
    for (const field of [
      { generation: "c".repeat(64) },
      { deployment_id: "dpl_Synthetic42" },
      { head_sha: "d".repeat(40) },
      { pr_number: "42" },
    ]) {
      const other = targetFor(field);
      for (const state of ["passed", "failed", "running"]) {
        assert.deepEqual(
          plan({ runs: [run({ target: other, state })] }),
          { state: "missing", flows: "payments,admin" },
          `${JSON.stringify(field)} ${state}`
        );
      }
    }
  });

  test("a newer generation needs its own evidence", () => {
    const newer = targetFor({ generation: "e".repeat(64) });
    assert.deepEqual(
      planPreviewCoverage({ target: newer, flows: "admin", runs: [run({ target: newer, flows: "payments" }), run()] }),
      { state: "missing", flows: "admin" }
    );
  });

  test("rejects duplicate run IDs, even at other attempts", () => {
    assert.deepEqual(plan({ runs: [run({ run_id: "7" }), run({ run_id: "7", run_attempt: "2" })] }), unknown);
    assert.deepEqual(
      plan({ runs: [run({ run_id: "7" }), run({ run_id: "7", target: targetFor({ pr_number: "42" }) })] }),
      unknown
    );
  });

  test("rejects malformed or noncanonical targets", () => {
    for (const change of [
      { environment_id: previewEnvironmentId({ repositoryId, prNumber: "42" }) },
      { environment_id: previewEnvironmentId({ repositoryId: "1", prNumber: "41" }) },
      { pr_number: "041" },
      { pr_number: "0" },
      { pr_number: "+41" },
      { pr_number: 41 },
      { head_sha: "A".repeat(40) },
      { head_sha: "a".repeat(39) },
      { deployment_id: "Synthetic41" },
      { deployment_id: "dpl_" },
      { generation: "B".repeat(64) },
      { generation: "b".repeat(63) },
      { extra: "x" },
    ]) {
      const malformed = { ...target, ...change };
      assert.deepEqual(plan({ target: malformed }), unknown, JSON.stringify(change));
      assert.deepEqual(plan({ runs: [run({ target: malformed })] }), unknown, `run ${JSON.stringify(change)}`);
    }
    const { generation: _, ...partial } = target;
    assert.deepEqual(plan({ target: partial }), unknown);
    for (const value of [undefined, null, "target", [target], Object.assign(Object.create(null), target)]) {
      assert.deepEqual(plan({ target: value }), unknown);
    }
  });

  test("rejects empty, noncanonical and mixed flow selections", () => {
    for (const flows of [
      "",
      " ",
      "admin,payments",
      "payments, admin",
      " payments,admin",
      "payments,admin,",
      "payments,,admin",
      "admin,admin",
      "all,admin",
      "none,admin",
      "all,none",
      "ALL",
      "unknown-flow",
      WORKSPACE_E2E_FLOW_IDS.join(","),
      ["payments"],
      undefined,
      new String("all"),
    ]) {
      assert.deepEqual(plan({ flows }), unknown, `request ${String(flows)}`);
      if (flows !== "none") {
        assert.deepEqual(plan({ runs: [run({ flows })] }), unknown, `run ${String(flows)}`);
      }
    }
  });

  test("a run that selected none is invalid evidence", () => {
    assert.deepEqual(plan({ runs: [run({ flows: "none" })] }), unknown);
    assert.deepEqual(plan({ flows: "none", runs: [run({ flows: "none" })] }), unknown);
  });

  test("rejects malformed run fields", () => {
    for (const change of [
      { run_id: "0" },
      { run_id: "01" },
      { run_id: 12 },
      { run_id: "99999999999999999" },
      { run_attempt: "0" },
      { run_attempt: "1.0" },
      { run_attempt: 1 },
      { state: "success" },
      { state: "Passed" },
      { state: undefined },
      { description: "E2E covered payments,admin" },
      { label: "e2e:all" },
    ]) {
      assert.deepEqual(plan({ runs: [run(change)] }), unknown, JSON.stringify(change));
    }
    const { state: _, ...stateless } = run();
    assert.deepEqual(plan({ runs: [stateless] }), unknown);
  });

  test("rejects commit statuses in place of run evidence", () => {
    const status = {
      context: "Workspace E2E",
      state: "success",
      description: "E2E covered payments,admin",
      target_url: "https://example.invalid/runs/1",
    };
    assert.deepEqual(plan({ runs: [status] }), unknown);
    assert.deepEqual(plan({ runs: [run(), status] }), unknown);
  });

  test("rejects unexpected input fields, including labels", () => {
    assert.deepEqual(planPreviewCoverage({ target, flows: "admin", runs: [], label: "e2e:all" }), unknown);
    assert.deepEqual(planPreviewCoverage({ target, flows: "admin" }), unknown);
    for (const input of [undefined, null, "plan", [], Object.create({ target, flows: "admin", runs: [] })]) {
      assert.deepEqual(planPreviewCoverage(input), unknown);
    }
  });

  test("requires a plain dense bounded run array", () => {
    const sparse = [run()];
    sparse.length = 2;
    const extra = [run()];
    extra.note = "x";
    const subclass = new (class extends Array {})();
    subclass.push(run());
    for (const runs of [sparse, extra, subclass, { 0: run(), length: 1 }, "runs", undefined, null]) {
      assert.deepEqual(plan({ runs }), unknown);
    }
    const bounded = Array.from({ length: maxPreviewCoverageRuns }, () => run({ state: "superseded" }));
    assert.deepEqual(plan({ runs: bounded }), { state: "missing", flows: "payments,admin" });
    assert.deepEqual(plan({ runs: [...bounded, run()] }), unknown);
  });

  test("never invokes getters or proxy traps, and never throws", () => {
    let touched = false;
    const touch = () => {
      touched = true;
      return "passed";
    };
    const withGetter = run();
    Object.defineProperty(withGetter, "state", { get: touch, enumerable: true });
    const getterRuns = [];
    Object.defineProperty(getterRuns, "0", { get: () => ((touched = true), run()), enumerable: true, configurable: true });
    const trap = new Proxy(run(), {
      get: () => {
        touched = true;
      },
      getOwnPropertyDescriptor: () => {
        touched = true;
      },
    });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const hidden = run();
    Object.defineProperty(hidden, "secret", { value: "x", enumerable: false });
    const symbol = { ...run(), [Symbol("x")]: "x" };
    const hostileTarget = { ...target };
    Object.defineProperty(hostileTarget, "generation", { get: touch, enumerable: true });

    for (const input of [
      { target, flows: "admin", runs: [withGetter] },
      { target, flows: "admin", runs: getterRuns },
      { target, flows: "admin", runs: [trap] },
      { target, flows: "admin", runs: new Proxy([], {}) },
      { target, flows: "admin", runs: [revoked.proxy] },
      { target, flows: "admin", runs: [hidden] },
      { target, flows: "admin", runs: [symbol] },
      { target: hostileTarget, flows: "admin", runs: [] },
      new Proxy({ target, flows: "admin", runs: [] }, {}),
      revoked.proxy,
    ]) {
      assert.deepEqual(planPreviewCoverage(input), unknown);
    }
    assert.equal(touched, false);
  });

  test("snapshots inputs and returns fresh frozen results", () => {
    const runs = [run({ flows: "payments", state: "failed" })];
    const input = { target: { ...target }, flows: "payments,admin", runs };
    const result = planPreviewCoverage(input);
    assert.deepEqual(result, { state: "rerun-required", flows: "payments" });
    assert.ok(Object.isFrozen(result));
    runs[0].state = "passed";
    input.target.generation = "f".repeat(64);
    assert.deepEqual(result, { state: "rerun-required", flows: "payments" });
    assert.deepEqual(planPreviewCoverage(input), { state: "missing", flows: "payments,admin" });
  });

  test("never echoes provider IDs or raw evidence", () => {
    const evidence = run({ run_id: "424242", state: "failed" });
    const text = JSON.stringify(plan({ runs: [evidence] }));
    for (const value of ["424242", target.deployment_id, target.generation, target.head_sha, target.environment_id]) {
      assert.ok(!text.includes(value));
    }
  });
});
