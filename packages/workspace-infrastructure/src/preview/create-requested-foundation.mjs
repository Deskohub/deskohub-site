// Explicit, protected-main operation only. No default provider, deployment
// entry point, secret payload, service creation or automatic retry.
import * as Redacted from "effect/Redacted";
import { refuse } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { inspectPreviewSandbox } from "../../../../.github/actions/workspace-backend-preview/sandbox-setup.mjs";
import { createPreviewFoundation } from "./preview-foundation-creation.ts";
import { registerPreviewProvision } from "./preview-provision.ts";
import { requestedPreview } from "./requested-preview.mjs";

async function create(input) {
  const current = await requestedPreview(input);
  if (current.state !== "requested") return current;
  const { requested, controller, scope, stillRequested } = current;
  const { accessToken, request } = scope;
  const ready = async () => (await inspectPreviewSandbox({ accessToken, request })).state === "verified";
  if (!await ready()) return refuse("sandbox-unverified");
  const plan = await controller.planRollout();
  if (plan.state !== "planned") return plan;
  const prepared = await controller.prepareProvision(plan);
  if (prepared.state !== "prepared") return prepared;
  if (prepared.action !== "create") return refuse("initial-provision-required");
  const registration = await registerPreviewProvision(prepared);
  if (registration?.action !== "create") return refuse("rollout-unverified");
  const checkpoint = await controller.beginFoundation(prepared);
  if (checkpoint.state !== "prepared") return checkpoint;
  if (!stillRequested()) return refuse("request-stale");
  const receipt = await createPreviewFoundation({
    prNumber: Number(requested.pr_number),
    accessToken: Redacted.make(accessToken),
    request,
    authorize: async (logicalId) =>
      await checkpoint.beforeWrite(logicalId) && stillRequested(),
  });
  if (!receipt || !await ready()) return refuse("foundation-unconfirmed");
  const confirmed = await checkpoint.confirm(receipt);
  if (!stillRequested()) return refuse("request-stale-after-create");
  if (!confirmed) return refuse("foundation-unconfirmed");
  return { state: "foundation-created", pr_number: requested.pr_number, head_sha: requested.head_sha };
}

export const createRequestedFoundation = (input) =>
  create(input).catch(() => refuse("foundation-unconfirmed"));
