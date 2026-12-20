// Version 1 of a retiring deployment's runtime secret, read back from the
// binding that installed it after the deployment's Vercel URL is gone.
//
// The caller has independently established the retiring PR's bindings and the
// live identity of the deployment's runtime secret container. The runtime
// record cannot be rebuilt without the URL, so the binding digest is taken
// from the stored intent and must agree across the pair. The original claim,
// approval generation and secret generation also come from that intent alone;
// every other field must match the bindings, including the build generation,
// writer endpoint and callback origin digest. The container must be the
// original ungranted one at the intent's secret generation, with exactly the
// given creation time and etag, and the secret must hold version 1 alone.
//
// Metadata and journal reads only: no payload, IAM, write, permission or lease
// check, and no log. The parent controller verifies live inventory, authority
// and drain separately. Any doubt is `undefined`; never throws.
import { isDeepStrictEqual, types } from "node:util";
import { buildRecordScope } from "./build-record.mjs";
import {
  etagPattern,
  initialVersion,
  isSecretCreateTime,
  readInitialDeploymentVersion,
} from "./database-version.mjs";
import { applicationBindings, installedDeploymentBinding } from "./deployment-binding-evidence.mjs";
import { readDeploymentBinding } from "./deployment-binding-journal.mjs";
import { verifyOriginalDeploymentContainer } from "./environment-secret.mjs";
import { copyDataFields, distinctAccessTokens, evidenceDigest, isPlainData } from "./inventory-evidence.mjs";
import { requestableRef } from "./inventory-scope.mjs";

const inputFields = ["desired", "bindings", "secret", "sandboxAccessToken", "bindingJournalToken", "request"];

// One independent copy of exactly the input fields, taken synchronously.
function retiringSource(input) {
  const copy = !types.isProxy(input) && copyDataFields(input, inputFields);
  if (!copy || types.isProxy(copy.secret) || !isPlainData(copy.desired)) return;
  const secret = copyDataFields(copy.secret, ["createTime", "etag"]);
  const { sandboxAccessToken, bindingJournalToken, request } = copy;
  if (
    !secret ||
    !isSecretCreateTime(secret.createTime) ||
    typeof secret.etag !== "string" ||
    !etagPattern.test(secret.etag) ||
    !distinctAccessTokens([sandboxAccessToken, bindingJournalToken]) ||
    typeof request !== "function"
  )
    return;
  const scope = buildRecordScope(copy.desired);
  const bindings = applicationBindings(scope, copy.bindings);
  if (
    !bindings ||
    !requestableRef(scope.canonical.branch.head_ref) ||
    bindings.database.version !== initialVersion
  )
    return;
  return {
    desired: scope.canonical,
    bindings,
    secret,
    sandboxAccessToken,
    bindingJournalToken,
    request,
    deploymentId: bindings.approval.vercel_deployment_id,
  };
}

async function retiringVersion(source) {
  const {
    desired,
    deploymentId,
    secret,
    sandboxAccessToken: accessToken,
    bindingJournalToken,
    request,
  } = source;
  const intent = await readDeploymentBinding({
    desired,
    accessToken: bindingJournalToken,
    request,
    phase: "intent",
  });
  if (!intent) return;
  const proof = installedDeploymentBinding(source, intent, secret);
  const original = () =>
    verifyOriginalDeploymentContainer({
      desired,
      deploymentId,
      generation: proof.identity.secret_generation,
      ...secret,
      accessToken,
      request,
    });
  const read = () => readInitialDeploymentVersion({ desired, deploymentId, accessToken, request });
  if (!(await original())) return;
  const version = await read();
  if (!version) return;
  const pair = await proof.pair(version);
  if (
    !pair ||
    !isDeepStrictEqual(pair.intent, intent) ||
    !(await original()) ||
    !isDeepStrictEqual(await read(), version) ||
    !(await proof.pair(version, pair))
  )
    return;
  return Object.freeze({
    version: Object.freeze({ version: initialVersion, createTime: version.createTime, etag: version.etag }),
    approvalGeneration: intent.entry.approval_generation,
    installationDigest: evidenceDigest(pair),
  });
}

// Keep the original receipt generations in the drain proof independently of
// the mutable reader grants. A recreated object cannot inherit this digest.
export async function readRetiringInstallation(input) {
  try {
    const source = retiringSource(input);
    return source ? await retiringVersion(source) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The frozen `{ version: "1", createTime, etag }` of the retiring deployment's
 * runtime secret, installed by exactly this deployment's binding, or
 * `undefined`. Takes every input before its first await. Never throws.
 * @param {{
 *   desired: object,
 *   bindings: { approval: object, rollout: object, database: object, callback: { originDigest: string } },
 *   secret: { createTime: string, etag: string },
 *   sandboxAccessToken: string,
 *   bindingJournalToken: string,
 *   request: typeof fetch,
 * }} input
 * @returns {Promise<Readonly<{ version: "1", createTime: string, etag: string }> | undefined>}
 */
export async function readRetiringDeploymentVersion(input) {
  return (await readRetiringInstallation(input))?.version;
}
