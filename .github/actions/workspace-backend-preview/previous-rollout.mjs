// The preview environment a protected update rollout replaces.
//
// `previousRollout` is synchronous and pure: it reads no environment,
// provider or clock. It takes the private results `observePreviewRollout`
// kept from one planner observation and names the earlier head every service
// still serves, only when that rollout updates every canonical service of
// the canonical desired environment in place and creates no queue, and every
// observed service is present, ready, canonically named and agrees on one
// earlier commit, one earlier frontend deployment, one image digest, the
// desired branch tag, the rollout's approved database branch and one database
// pin served by the writer endpoint. Every other input resolves to
// `undefined`. The result names what was serving; it grants no authority.
import { isDeepStrictEqual } from "node:util";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { databaseEndpointPattern, digestPattern, isObject } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { servingDatabase } from "./rollout-plan.mjs";
import { branchIdPattern, deploymentPattern, repositoryId, shaPattern } from "./target.mjs";

/** The one value every service reports for `key`, if it matches `pattern`. */
const sharedValue = (values, key, pattern) => {
  const [first, ...rest] = values.map((value) => value[key]);
  return typeof first === "string" && pattern.test(first) && rest.every((value) => value === first)
    ? first
    : undefined;
};

/** Every canonical service is updated in place and nothing else changes. */
const updatesEveryService = (rollout, desired) =>
  isObject(rollout) &&
  rollout.state === "planned" &&
  rollout.action === "provision" &&
  rollout.environment_id === desired.environment_id &&
  rollout.head_sha === desired.version.head_sha &&
  isDeepStrictEqual(rollout.queues, []) &&
  isDeepStrictEqual(
    rollout.services,
    Object.entries(desired.resources.services).map(([role, name]) => ({ role, name, change: "update" }))
  );

/** The present, ready and canonically named service of every role. */
const readyServices = (services, desired) => {
  if (!isObject(services)) return undefined;
  const values = Object.entries(desired.resources.services).map(([role, name]) => {
    const entry = services[role];
    const value = isObject(entry) && entry.state === "present" ? entry.value : undefined;
    return isObject(value) && value.ready === true && value.name === name ? value : undefined;
  });
  return values.every(Boolean) ? values : undefined;
};

/**
 * The environment every service still serves before an update rollout, or
 * `undefined` on any doubt.
 * @param {{
 *   desired: unknown,
 *   rollout: unknown,
 *   services: unknown,
 *   writerEndpoint: unknown,
 * }} input
 * @returns {{
 *   previous: ReturnType<typeof desiredPreviewEnvironment>,
 *   servingDatabase: { version: string, endpoint: string },
 *   imageDigest: string,
 *   deploymentId: string,
 * } | undefined}
 */
export const previousRollout = (input) => {
  try {
    const { desired, rollout, services, writerEndpoint } = input;
    const canonical = canonicalDesired(desired);
    if (!canonical || !updatesEveryService(rollout, canonical)) return undefined;
    if (typeof writerEndpoint !== "string" || !databaseEndpointPattern.test(writerEndpoint)) return undefined;
    const values = readyServices(services, canonical);
    if (!values) return undefined;

    const commit = sharedValue(values, "commit_sha", shaPattern);
    const deploymentId = sharedValue(values, "deployment_id", deploymentPattern);
    const imageDigest = sharedValue(values, "image_digest", digestPattern);
    const branchId = sharedValue(values, "database_branch_id", branchIdPattern);
    if (
      !commit ||
      !deploymentId ||
      !imageDigest ||
      !branchId ||
      typeof rollout.deployment_id !== "string" || !deploymentPattern.test(rollout.deployment_id) ||
      deploymentId === rollout.deployment_id ||
      branchId !== rollout.database_branch_id ||
      !values.every((value) => value.branch_tag === canonical.branch.backend_branch_tag)
    ) {
      return undefined;
    }

    const previous = desiredPreviewEnvironment({
      repository_id: repositoryId,
      pr_number: canonical.resources.pr_number,
      head_sha: commit,
      head_ref: canonical.branch.head_ref,
    });
    // The update must replace the earlier head's revision, not share its tag.
    if (
      commit === canonical.version.head_sha ||
      previous.version.revision_tag === canonical.version.revision_tag ||
      previous.environment_id !== canonical.environment_id
    ) {
      return undefined;
    }

    const pin = servingDatabase(canonical, { services });
    if (!pin || pin.endpoint !== writerEndpoint) return undefined;
    return { previous, servingDatabase: { ...pin }, imageDigest, deploymentId };
  } catch {
    return undefined;
  }
};
