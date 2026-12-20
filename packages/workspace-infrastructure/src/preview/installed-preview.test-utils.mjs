import { setup } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.test-utils.mjs";
import { initialServiceSandbox } from "./initial-service-deploy.test-utils.mjs";
import { runtimeRecordSandbox } from "./runtime-record-sandbox.test-utils.mjs";

// The sandbox records all provider calls, including the read-only policy
// lookups and Vercel credential exchange which use POST. Secret access is
// never a metadata lookup, even when it uses GET.
export function isPreviewMetadataRead({ method, host, path }) {
  if (method === "GET") return !path.endsWith(":access");
  if (method !== "POST") return false;
  return (host === "api.vercel.com" && path === "/v2/oauth/access_token") ||
    (host.endsWith(".googleapis.com") && path.endsWith(":getIamPolicy"));
}

/**
 * Give one `initialServiceSandbox().forBuild` run the installed record path:
 * the deployment's runtime record shares the sandbox, separate synthetic
 * writer credentials replace the fixture-only `acceptRuntimeBinding`, and
 * the probe reads the record only while its live policy grants the reader.
 * `hooks.decide(permission)` answers each record decision; `decisions`
 * lists them.
 */
export function installedRun(sandbox, run, deploymentId) {
  const record = runtimeRecordSandbox(sandbox, run, deploymentId);
  const decisions = [];
  const hooks = {};
  const { acceptRuntimeBinding: _manual, sendFrontend: _handoff, ...scope } = run.options;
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
  return { ...run, options, decisions, hooks, record };
}

/**
 * The run a later stage reads after `createInstalledPreview`: no writer
 * credential or record authorization, only the binding journal reader.
 */
export function publishedInstalledRun(run) {
  const { recordAccess: _access, authorizeRecord: _writer, ...options } = run.options;
  return { ...run, options: { ...options, bindingJournalToken: run.record.viewerToken } };
}

export function installedSandbox(options) {
  const suite = setup();
  const sandbox = initialServiceSandbox(options);
  const forPr = (number, before, after) => {
    const run = sandbox.forPr(suite, number, before, after);
    const approved = suite.approvals.find((row) => Number(row.pr_number) === number);
    return { ...installedRun(sandbox, run, approved.vercel_deployment_id), approved };
  };
  return { suite, sandbox, forPr };
}

// A successful confirmation must observe this installation again after
// the last environment read. No request count or ordering within a pass
// is part of the contract.
export function confirmedAfterInventory(record, host, start = 0) {
  const calls = record.calls.slice(start);
  const last = calls.findLastIndex(call => call.host === host);
  const suffix = "/secrets/" + record.identity.secretId + "/versions/1";
  return last >= 0 && calls.slice(last + 1).some(call =>
    call.host === "secretmanager.googleapis.com" && call.method === "GET" && call.path.endsWith(suffix)
  );
}
