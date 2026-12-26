import assert from "node:assert/strict";
import { initialServiceSandbox } from "./initial-service-deploy.test-utils.mjs";
import { publishForDrain } from "./preview-shutdown.test-utils.mjs";
import { prepareDiscoveredApproval } from "../../../../.github/actions/workspace-backend-preview/approval-controller.mjs";
import { readPreviewApprovalRecord } from "../../../../.github/actions/workspace-backend-preview/approval-record.mjs";
import { accept, integrationReady, setup, sha } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.test-utils.mjs";

export const changeFixture = ({mock = initialServiceSandbox({ recordCalls: false }), suite = setup()} = {}) => {
  const publish = async (number) => {
    const run = mock.forPr(suite, number);
    await publishForDrain(run);
    return run;
  };
  // Pass the `integrated` binding when the journey already integrated the
  // pushed head; otherwise the integration becomes ready here.
  const change = async (run, head = sha("b"), deploymentId, integrated) => {
    const number = Number(run.desired.resources.pr_number);
    const pr = suite.world.prs.get(number);
    pr.head.sha = head;
    const previous = run.desired;
    const fresh = integrated ?? integrationReady(suite.world, number, head, pr.head.ref, deploymentId);
    const requested = accept(suite.world, number);
    const desired = requested.environment;
    const env = { ...run.options.env, HEAD_SHA: head };
    const interventions = {};
    const approvals = [];
    const stops = [];
    const writes = [];
    const held = [];
    let review;
    const request = async (input, init) => {
      const url = new URL(input);
      if (init.method === "POST" && url.pathname.endsWith(":setIamPolicy")) writes.push(url.pathname);
      if (url.pathname.startsWith("/upload/")) held.push(url.searchParams.get("name"));
      const intercepted = await interventions.request?.(url, init);
      if (intercepted) return intercepted;
      const response = await run.options.request(input, init);
      if (url.pathname.endsWith("/approvals")) {
        const [item] = await response.json();
        return Response.json([{ ...item, comment: review }]);
      }
      return response;
    };
    const input = {
      ...run.options, requested, env, request,
      authorizeChange: async (target) => {
        assert.ok(Object.isFrozen(target));
        approvals.push(target);
        return interventions.authorize ? interventions.authorize(target) : true;
      },
      verifyPublishersStopped: async (target) => {
        assert.ok(Object.isFrozen(target));
        stops.push(target);
        return interventions.stopped ? interventions.stopped(target) : true;
      },
    };
    const readLedger = () => readPreviewApprovalRecord({ request, accessToken: input.approvalAccessToken });
    const prepare = async () => {
      const result = await prepareDiscoveredApproval(input);
      assert.equal(result.state, "prepared");
      const { decision, comment } = JSON.parse(result.output);
      assert.equal(decision.approval.head_sha, head);
      assert.equal(decision.approval.vercel_deployment_id, fresh.vercel_deployment_id);
      review = comment;
      input.output = result.output;
      return decision;
    };
    const decision = await prepare();
    const ledger = await readLedger();
    assert.equal(ledger.generation, decision.generation);
    const approval = ledger.approvals.find((row) => row.pr_number === String(number));
    assert.equal(approval.head_sha, previous.version.head_sha);
    return { run, pr, previous, desired, decision, input, approval, approvals, stops, writes, held,
      prepare, readLedger, ledger, interventions, review: (comment) => { review = comment; } };
  };
  const prepared = async (number = 1) => change(await publish(number));
  return { mock, suite, publish, change, prepared };
};
