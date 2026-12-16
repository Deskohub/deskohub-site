// Conditional transitions for one PR's Workspace preview build record.
//
// `transitionBuildRecord` moves the record that `readBuildRecord` reads
// between idle and owned, and only from the generation the caller
// verified:
//
// - `claim`: the idle record (`owner: null`) at `generation` becomes owned
//   by `claim`;
// - `publish`: keep the same owner but consume the claimed generation so
//   competing publishers with that receipt cannot both proceed;
// - `release`: the record owned by exactly `claim` at `generation` becomes
//   idle again.
//
// In order, stopping at the first doubt:
// 1. rebuild the canonical desired environment and the record's scope, and
//    check the claim binds exactly this repository, environment, PR, workflow
//    and the desired head;
// 2. read the record afresh and require the same `generation` and the
//    expected starting state;
// 3. require `await authorize() === true`; the caller fences everything
//    else (workflow identity, lease, approval, attempt, liveness) there;
// 4. upload the new record with `ifGenerationMatch: generation`, so a
//    missing record is never created and a concurrent change is never
//    overwritten;
// 5. read the record again and require the generation the upload returned
//    with exactly the written content.
//
// Resolves to `{ state: "claimed" | "publishing" | "released", generation }` with the new
// generation only after step 5, otherwise to `{ state: "refused", reason }`
// with a fixed reason. A lost, failed or unexpected write response is
// `write-unconfirmed`: the record may or may not have changed, so nothing is
// retried or recovered and the caller must treat the environment as blocked
// until an independent check settles it. No provider message, body or
// credential leaves this module, and no default transport exists: the
// caller injects `request`.
import { claimKeys } from "./inventory-scope.mjs";
import { isDeepStrictEqual } from "node:util";
import {
  buildRecordSchema,
  buildRecordScope,
  decimalPattern,
  readBuildRecord,
  readClaim,
} from "./build-record.mjs";
import { accessTokenPattern, hasStringFields } from "./inventory-evidence.mjs";
import { replaceStoredRecord } from "./record-storage-write.mjs";

const completed = { claim: "claimed", publish: "publishing", release: "released" };

const refused = (reason) => ({ state: "refused", reason });

/** The record a claim's binding names, owned by it or idle. */
const recordFor = (claim, owned) => ({
  schema: buildRecordSchema,
  repository_id: claim.repository_id,
  environment_id: claim.environment_id,
  pr_number: claim.pr_number,
  workflow_id: claim.workflow_id,
  owner: owned
    ? {
        run_id: claim.run_id,
        run_attempt: claim.run_attempt,
        workflow_sha: claim.workflow_sha,
        head_sha: claim.head_sha,
      }
    : null,
});

/** The claim, only when it is exactly the flattened shape bound to this scope and head. */
const exactClaim = (claim, scope, workflowId) => {
  if (!hasStringFields(claim, claimKeys)) return undefined;
  let parsed;
  try {
    parsed = readClaim(recordFor(claim, true), scope, workflowId);
  } catch {
    return undefined;
  }
  if (!isDeepStrictEqual(parsed, claim)) return undefined;
  if (claim.head_sha !== scope.canonical.version.head_sha) return undefined;
  return parsed;
};

/** An initial slot has the same owner-free encoding as a successful release. */
export const initialBuildBytes = (claim, scope, workflowId) => {
  const owner = exactClaim(claim, scope, workflowId);
  return owner && JSON.stringify(recordFor(owner, false));
};

/**
 * Updates one PR's build record with a conditional write.
 * @param {{
 *   operation: "claim" | "publish" | "release",
 *   desired: unknown,
 *   accessToken: unknown,
 *   workflowId: unknown,
 *   request: typeof fetch,
 *   claim: unknown,
 *   generation: unknown,
 *   authorize: () => boolean | Promise<boolean>,
 * }} input
 * @returns {Promise<
 *   | { state: "claimed" | "publishing" | "released", generation: string }
 *   | { state: "refused", reason: string }>}
 */
export const transitionBuildRecord = async ({
  operation,
  desired,
  accessToken,
  workflowId,
  request,
  claim,
  generation,
  authorize,
}) => {
  if (operation !== "claim" && operation !== "publish" && operation !== "release") return refused("invalid-operation");
  if (typeof request !== "function" || typeof authorize !== "function") return refused("invalid-input");
  if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) return refused("invalid-input");
  if (typeof workflowId !== "string" || !decimalPattern.test(workflowId)) return refused("invalid-input");
  if (typeof generation !== "string" || !decimalPattern.test(generation)) return refused("invalid-input");
  const scope = buildRecordScope(desired);
  if (!scope) return refused("invalid-scope");
  const owner = exactClaim(claim, scope, workflowId);
  if (!owner) return refused("invalid-claim");

  const source = { desired: scope.canonical, accessToken, workflowId, request };
  const before = await readBuildRecord(source);
  if (!before) return refused("record-unverified");
  if (before.generation !== generation) return refused("record-changed");
  const expectedBefore = operation === "claim" ? null : owner;
  if (!isDeepStrictEqual(before.claim, expectedBefore)) {
    return refused(operation === "claim" ? "record-not-idle" : "record-not-owned");
  }

  let authorized;
  try {
    authorized = (await authorize()) === true;
  } catch {
    authorized = false;
  }
  if (!authorized) return refused("unauthorized");

  let written;
  try {
    written = await replaceStoredRecord(
      request, accessToken, scope, generation, JSON.stringify(recordFor(owner, operation !== "release"))
    );
  } catch (error) {
    return refused(error?.reason === "write-conflict" ? "write-conflict" : "write-unconfirmed");
  }

  // The upload's own answer is not enough: confirm the live object holds
  // exactly what was written, at the generation the upload returned.
  const after = await readBuildRecord(source);
  if (
    !after ||
    after.generation !== written ||
    !isDeepStrictEqual(after.claim, operation === "release" ? null : owner)
  ) {
    return refused("write-unconfirmed");
  }
  return { state: completed[operation], generation: written };
};
