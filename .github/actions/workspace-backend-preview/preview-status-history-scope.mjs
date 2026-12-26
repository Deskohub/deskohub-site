// Canonical storage prefixes, keys and parsers for preview E2E status intents
// and their paired receipts. Both name one environment, head and pre-POST
// status history digest under separate prefixes outside every other record.
import { environmentIdPattern } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { hexDigestPattern } from "./inventory-evidence.mjs";
import { shaPattern } from "./target.mjs";

function previewStatusRecords(root) {
  function prefix(environmentId, headSha) {
    if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
      throw new TypeError("Invalid environment ID.");
    }
    if (typeof headSha !== "string" || !shaPattern.test(headSha)) {
      throw new TypeError("Invalid head SHA.");
    }
    return `${root}${environmentId}/${headSha}/`;
  }

  function key(environmentId, headSha, beforeDigest) {
    const headPrefix = prefix(environmentId, headSha);
    if (typeof beforeDigest !== "string" || !hexDigestPattern.test(beforeDigest)) {
      throw new TypeError("Invalid status history digest.");
    }
    return `${headPrefix}${beforeDigest}.json`;
  }

  function parse(name) {
    if (typeof name !== "string" || !name.startsWith(root) || !name.endsWith(".json")) return undefined;
    const parts = name.slice(root.length, -".json".length).split("/");
    if (parts.length !== 3) return undefined;
    const [environmentId, headSha, beforeDigest] = parts;
    try {
      if (key(environmentId, headSha, beforeDigest) !== name) return undefined;
    } catch {
      return undefined;
    }
    return { environmentId, headSha, beforeDigest };
  }

  return Object.freeze({ prefix, key, parse });
}

export const previewStatuses = previewStatusRecords("preview-e2e-statuses/v1/");
export const previewStatusReceipts = previewStatusRecords("preview-e2e-status-receipts/v1/");
