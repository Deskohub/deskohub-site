import { setup } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.test-utils.mjs";
import { initialServiceSandbox } from "./initial-service-deploy.test-utils.mjs";
import { runtimeRecordSandbox } from "./runtime-record-sandbox.test-utils.mjs";

export function installedSandbox() {
  const suite = setup();
  const sandbox = initialServiceSandbox();
  const forPr = (number, before, after) => {
    const run = sandbox.forPr(suite, number, before, after);
    const approved = suite.approvals.find((row) => Number(row.pr_number) === number);
    const record = runtimeRecordSandbox(sandbox, run, approved.vercel_deployment_id);
    const decisions = [];
    const hooks = {};
    const { acceptRuntimeBinding: _manual, sendFrontend, ...scope } = run.options;
    const options = {
      ...scope,
      request: record.request,
      recordAccess: record.credentials,
      authorizeRecord: async (permission) => {
        decisions.push(permission);
        return hooks.decide ? hooks.decide(permission) : true;
      },
      sendFrontend: (input, init) => run.probe(record.runtime, input, init),
    };
    return { ...run, approved, options, decisions, hooks, record };
  };
  return { suite, sandbox, forPr };
}
