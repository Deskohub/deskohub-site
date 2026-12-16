// Protected main only. This entry point has no default transport or CLI.
// Never accept a repository URI, precomputed plan or permission to create
// from a caller. The only possible operation targets the requested PR.
import * as Redacted from "effect/Redacted";
import { refuse } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { inspectPreviewSandbox } from "../../../../.github/actions/workspace-backend-preview/sandbox-setup.mjs";
import { createPreviewRegistry } from "./preview-registry-creation.ts";
import { requestedPreview } from "./requested-preview.mjs";

async function create(input) {
  const current = await requestedPreview(input);
  if (current.state !== "requested") return current;
  const { requested, controller, scope, stillRequested } = current;
  const { accessToken, request } = scope;
  const ready = async () => (await inspectPreviewSandbox({ accessToken, request })).state === "verified";
  if (!await ready()) return refuse("sandbox-unverified");
  const checkpoint = await controller.prepareRegistry();
  if (checkpoint.state !== "prepared") return checkpoint;
  if (!stillRequested()) return refuse("request-stale");
  const receipt = await createPreviewRegistry({
    prNumber: Number(requested.pr_number),
    accessToken: Redacted.make(accessToken),
    request,
    authorize: async () => await ready() && await checkpoint.beforeCreate() && stillRequested(),
  });
  if (!receipt || !await ready()) return refuse("registry-unconfirmed");
  const confirmed = await checkpoint.confirm(receipt);
  // A verified Google create and a settled Alchemy write already happened.
  // Distinguish lost demand here from a refusal before a create was attempted.
  if (!stillRequested()) return refuse("request-stale-after-create");
  if (!confirmed) return refuse("registry-unconfirmed");
  return { state: "repository-created", pr_number: requested.pr_number, head_sha: requested.head_sha };
}

export const createRequestedRegistry = (input) =>
  create(input).catch(() => refuse("registry-unconfirmed"));
