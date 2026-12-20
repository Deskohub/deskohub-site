// Preflight for the first rollout only. Empty listings cannot reserve a
// name or prevent adoption by a later provider call.
import { isDeepStrictEqual } from "node:util";
import { observeCloudRunResidue } from "./cloud-run-residue.mjs";
import { observeIdentityResidue } from "./identity-residue.mjs";
import { refuse } from "./inventory-evidence.mjs";
import { arePreviewStagesAbsent, canonicalPreviewStage, observePreviewStages } from "./preview-state.mjs";
import { observeProjectGrants } from "./project-grants.mjs";

export const isInitialProvisionPlan = (plan, desired) => {
  const { services, queues } = desired.resources;
  return plan.action === "provision" &&
    plan.environment_id === desired.environment_id &&
    plan.head_sha === desired.version.head_sha &&
    isDeepStrictEqual(plan.services, Object.entries(services).map(([role, name]) =>
      ({ role, name, change: "create" }))) &&
    isDeepStrictEqual(plan.queues, Object.entries(queues).map(([topic, name]) =>
      ({ topic, name, change: "create" })));
};

// Only the protected controller supplies the plan and the sandbox reader.
// The normal rollout observations on either side check all canonical queues.
export const observeInitialProvision = async (plan, context) => {
  const desired = canonicalPreviewStage(context.requested.environment);
  if (!desired || !isInitialProvisionPlan(plan, desired)) return refuse("initial-provision-required");
  return observeEmptyPreview({ desired, accessToken: context.sandboxAccessToken, request: context.request });
};

// Both an initial repository and the later foundation need an empty stage
// in both the environment and the record stack, on both sides of the scans.
// Each caller also checks every queue independently of its state row.
export const observeEmptyPreview = async (scope) => {
  const empty = async () => arePreviewStagesAbsent(await observePreviewStages(scope));
  if (!await empty()) return refuse("stage-not-verified-empty");
  const [run, identity, grants] = await Promise.all([
    observeCloudRunResidue(scope),
    observeIdentityResidue(scope),
    observeProjectGrants(scope),
  ]);
  if ([run.services, run.revisions, identity.accounts, identity.secrets, grants].some(
    (state) => state !== "absent"
  )) return refuse("preview-not-verified-empty");
  if (!await empty()) return refuse("stage-not-verified-empty");
  return { state: "empty" };
};
