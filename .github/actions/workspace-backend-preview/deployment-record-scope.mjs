// Both records name one PR and full commit. Only the journal can also
// compare the live branch, because it is not part of the storage key.
import { environmentIdPattern } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { buildRecordScope } from "./build-record.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import { shaPattern } from "./target.mjs";

function deploymentRecords(root) {
  function prefix(environmentId) {
    if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
      throw new TypeError("Invalid environment ID.");
    }
    return root + environmentId + "/";
  }

  function key(environmentId, headSha) {
    if (typeof headSha !== "string" || !shaPattern.test(headSha)) throw new TypeError("Invalid head SHA.");
    return prefix(environmentId) + headSha + ".json";
  }

  function parse(name) {
    if (typeof name !== "string" || !name.startsWith(root) || !name.endsWith(".json")) return;
    const [environmentId, headSha] = name.slice(root.length, -".json".length).split("/");
    if (environmentIdPattern.test(environmentId) && shaPattern.test(headSha ?? "") &&
        key(environmentId, headSha) === name) return { environmentId, headSha };
  }

  function scopeOf({ desired }) {
    const scope = buildRecordScope(desired);
    if (!scope) return;
    const headSha = scope.canonical.version.head_sha;
    const headRef = scope.canonical.branch.head_ref;
    if (!requestableRef(headRef)) return;
    return {
      bucket: scope.bucket, key: key(scope.environmentId, headSha),
      repositoryId: scope.repositoryId, prNumber: scope.prNumber,
      environmentId: scope.environmentId, headSha, headRef,
    };
  }
  return Object.freeze({ prefix, key, parse, scopeOf });
}

export const deploymentRequests = deploymentRecords("preview-deployment-requests/v1/");
export const deploymentConfirmations = deploymentRecords("preview-deployment-confirmations/v1/");
