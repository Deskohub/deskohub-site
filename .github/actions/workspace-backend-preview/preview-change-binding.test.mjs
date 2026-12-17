import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { previewDatabaseEndpoint } from "../../../packages/workspace-cloud-run/src/preview-identity.mjs";
import { readPreviewChangeBinding } from "./preview-change-binding.mjs";
import {
  approvalAt,
  branchId,
  credentials,
  desiredAt,
  neonProjectId,
  shaA,
  shaB,
  transport,
  world,
} from "./preview-change-binding.test-utils.mjs";

const endpoint = previewDatabaseEndpoint("postgresql://ep-exact-1.eu-central-1.aws.neon.tech/neondb");

const bindingOf = (state, sha) => ({
  vercel_deployment_id: state.heads[sha].deployment.id,
  neon_project_id: neonProjectId,
  neon_branch_id: branchId,
  database_endpoint: endpoint,
  deployment_origin: `https://${state.heads[sha].deployment.url}`,
});

/** Reads A → B over `state`, with optional input overrides. */
const change = (state, { options, ...overrides } = {}) => {
  const { request, calls } = transport(state, options);
  const result = readPreviewChangeBinding({
    desired: desiredAt(shaB),
    approval: approvalAt(state, shaA),
    credentials,
    neonProjectId,
    request,
    ...overrides,
  });
  return { result, calls };
};

const deploymentReads = (calls, state, sha) =>
  calls.filter(({ path }) => path === `/v13/deployments/${state.heads[sha].deployment.url}`).length;

describe("readPreviewChangeBinding", () => {
  test("binds the approved head and a new head of the same ref on one Neon branch", async () => {
    const state = world();
    const { result, calls } = change(state);
    const binding = await result;
    assert.deepEqual(binding, {
      previous: desiredAt(shaA),
      previousBinding: bindingOf(state, shaA),
      nextBinding: bindingOf(state, shaB),
      nextApproval: { ...approvalAt(state, shaA), head_sha: shaB, vercel_deployment_id: "dpl_pr45bbb" },
    });
    assert.deepEqual(Object.keys(binding.nextApproval), Object.keys(approvalAt(state, shaA)));
    // Both protected discoveries ran twice, and only the token exchange was not a read.
    assert.equal(deploymentReads(calls, state, shaA), 2);
    assert.equal(deploymentReads(calls, state, shaB), 2);
    assert.deepEqual(
      calls.filter(({ method }) => method !== "GET").map(({ path }) => path).filter((path, i, all) => all.indexOf(path) === i),
      ["/v2/oauth/access_token"],
    );
  });

  test("refuses a same-head redeploy or sibling heads that share a revision tag, before any request", async () => {
    const sibling = `${shaA.slice(0, 16)}${"c".repeat(24)}`;
    for (const desired of [desiredAt(shaA), desiredAt(sibling)]) {
      const { result, calls } = change(world(), { desired });
      assert.equal(await result, undefined);
      assert.deepEqual(calls, []);
    }
  });

  test("refuses unsafe input without sending anything", async () => {
    const state = world();
    const approval = approvalAt(state, shaA);
    const otherPr = desiredAt(shaB, { number: 46 });
    const otherRef = desiredAt(shaB, { headRef: "feat/other" });
    const cases = [
      { desired: otherPr },
      { desired: otherRef },
      { desired: { ...desiredAt(shaB), environment_id: "wp-000000-45" } },
      { desired: undefined },
      { approval: { ...approval, extra: "1" } },
      { approval: { ...approval, pr_number: 45 } },
      { approval: { ...approval, head_ref: "feat/other" } },
      { approval: { ...approval, repository_id: "1" } },
      { approval: { ...approval, neon_project_id: "other-project" } },
      { approval: { ...approval, neon_branch_id: "Bad Branch" } },
      { neonProjectId: "other-project" },
      { neonProjectId: "Bad Project" },
      { credentials: undefined },
      { credentials: { ...credentials, NEON_API_KEY: undefined } },
      { credentials: { ...credentials, VERCEL_CLIENT_ID: " padded" } },
    ];
    for (const overrides of cases) {
      const { result, calls } = change(state, overrides);
      assert.equal(await result, undefined, JSON.stringify(overrides));
      assert.deepEqual(calls, [], JSON.stringify(overrides));
    }
    // No transport means no fallback to a global one.
    const fetch = globalThis.fetch;
    let used = false;
    globalThis.fetch = async () => { used = true; throw new Error("unexpected"); };
    try {
      for (const request of [undefined, "https://api.github.com"]) {
        assert.equal(await change(state, { request }).result, undefined);
      }
      assert.equal(await readPreviewChangeBinding({ desired: desiredAt(shaB), approval, credentials, neonProjectId }), undefined);
      assert.equal(await readPreviewChangeBinding(undefined), undefined);
    } finally {
      globalThis.fetch = fetch;
    }
    assert.equal(used, false);
    // A hostile input getter refuses instead of throwing.
    const hostile = { approval, credentials, neonProjectId, request: transport(state).request };
    Object.defineProperty(hostile, "desired", { enumerable: true, get() { throw new Error("boom"); } });
    assert.equal(await readPreviewChangeBinding(hostile), undefined);
    for(const level of ["options", "approval"]){
      const {request,calls}=transport(state);
      const input={desired:desiredAt(shaB),approval:{...approval},credentials,neonProjectId,request};
      const source=level==="options"?input:input.approval;
      const key=level==="options"?"desired":"head_ref";
      const field=source[key];
      let accessed=false;
      Object.defineProperty(source,key,{enumerable:true,get(){accessed=true;return field;}});
      assert.equal(await readPreviewChangeBinding(input),undefined);
      assert.equal(accessed,false);
      assert.deepEqual(calls,[]);
    }
  });

  test("refuses when the live providers no longer match the approval or the change", async () => {
    const cases = {
      "A has another deployment": (state) => { state.heads[shaA].deployment.id = "dpl_pr45new"; },
      "approval names another branch": (state, overrides) => { overrides.approval = { ...approvalAt(state, shaA), neon_branch_id: "br-old-1" }; },
      "Neon branch replaced": (state) => { state.branch.id = "br-new-2"; state.endpoints[0].branch_id = "br-new-2"; },
      "two writers": (state) => { state.endpoints.push({ ...state.endpoints[0], id: "ep-exact-2", host: "ep-exact-2.eu-central-1.aws.neon.tech" }); },
      "no writer": (state) => { state.endpoints = []; },
      "B has no deployment": (state) => { state.heads[shaB].records = []; },
      "B serves A's origin": (state) => { state.heads[shaB].statuses[0].environment_url = state.heads[shaA].statuses[0].environment_url; },
      "B reuses A's deployment ID": (state) => { state.heads[shaB].deployment.id = state.heads[shaA].deployment.id; },
      "B is built from another ref": (state) => { state.heads[shaB].deployment.gitSource.ref = "feat/other"; },
      "B status still pending": (state) => { state.heads[shaB].statuses[0].state = "pending"; },
      "malformed endpoint": (state) => { state.endpoints[0].type = 7; },
    };
    for (const [name, mutate] of Object.entries(cases)) {
      const state = world();
      // The stored approval is the one of the unchanged world.
      const overrides = { approval: approvalAt(world(), shaA) };
      mutate(state, overrides);
      assert.equal(await change(state, overrides).result, undefined, name);
    }
  });

  test("refuses drift between the first and second reads of either head", async () => {
    const drifts = {
      "A deployment replaced": (state) => { state.heads[shaA].deployment.id = "dpl_pr45new"; },
      "A newer status at another origin": (state) => {
        state.heads[shaA].statuses.push({ ...state.heads[shaA].statuses[0], id: 671, environment_url: "https://workspace-pr45-ddd.vercel.app/", created_at: "2026-12-02T00:00:00Z" });
      },
      "B deployment replaced": (state) => { state.heads[shaB].deployment.id = "dpl_pr45new"; },
      "B origin moved": (state) => { state.heads[shaB].statuses[0].environment_url = "https://workspace-pr45-ccc.vercel.app/"; },
      "writer moved": (state) => { state.endpoints[0] = { ...state.endpoints[0], id: "ep-exact-3", host: "ep-exact-3.eu-central-1.aws.neon.tech" }; },
      "branch replaced": (state) => { state.branch.id = "br-new-2"; state.endpoints[0].branch_id = "br-new-2"; },
    };
    // Reads run A, B, A, B; each Vercel read precedes its head's Neon read.
    // A trigger `[sha, n]` drifts just after the nth Vercel read of that head.
    // A change to B before B's first read is B's state, not drift.
    const afterA = [[shaA, 0], [shaB, 0]];
    const neon = [[shaB, 0], [shaA, 1], [shaB, 1]];
    const triggers = {
      "A deployment replaced": afterA,
      "A newer status at another origin": afterA,
      "B deployment replaced": [[shaB, 0]],
      "B origin moved": [[shaB, 0]],
      "writer moved": neon,
      "branch replaced": neon,
    };
    for (const [name, drift] of Object.entries(drifts)) {
      for (const [sha, at] of triggers[name]) {
        const state = world();
        const onDeployment = (read, count) => { if (read === sha && count === at) queueMicrotask(() => drift(state)); };
        const { result } = change(state, { options: { onDeployment } });
        assert.equal(await result, undefined, `${name} after Vercel read ${at + 1} of ${sha === shaA ? "A" : "B"}`);
      }
    }
  });

  test("snapshots every input before awaiting", async () => {
    const state = world();
    const { request } = transport(state);
    const input = { desired: desiredAt(shaB), approval: approvalAt(state, shaA), credentials: { ...credentials }, neonProjectId, request };
    const pending = readPreviewChangeBinding(input);
    input.desired.version.head_sha = shaA;
    input.approval.vercel_deployment_id = "dpl_swapped";
    input.credentials.NEON_API_KEY = "swapped-key";
    input.neonProjectId = "other-project";
    input.request = async () => { throw new Error("swapped transport"); };
    assert.equal((await pending)?.nextApproval.vercel_deployment_id, "dpl_pr45bbb");
  });

  test("a failing transport refuses with no origin or provider detail", async () => {
    const state = world();
    const request = async () => { throw new Error(`https://${state.heads[shaA].deployment.url} unavailable`); };
    assert.equal(await change(state, { request }).result, undefined);
    const status = async () => new Response("provider detail", { status: 500 });
    assert.equal(await change(state, { request: status }).result, undefined);
  });
});
