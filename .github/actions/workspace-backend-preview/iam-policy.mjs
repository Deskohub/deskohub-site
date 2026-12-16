// Request version 3 so conditional bindings are visible. IAM uses POST for
// this read. No request in this module can change a grant.
import { previewSandboxProject as project } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { fail } from "./inventory-evidence.mjs";
import { readResource } from "./provider-read.mjs";

export const iamApi = "https://iam.googleapis.com/v1";

export const readServiceAccountPolicy = async (request, accessToken, email, reason) => {
  const name = `projects/${project}/serviceAccounts/${encodeURIComponent(email)}`;
  const policy = await readResource(
    request, accessToken, `${iamApi}/${name}:getIamPolicy?options.requestedPolicyVersion=3`,
    { method: "POST", reason }
  );
  return policy === undefined ? fail(reason) : policy;
};

const maxEtagLength = 256;
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * The IAM policy's etag, only when it is canonical standard base64 of at
 * least one byte: bounded, without whitespace, and re-encoding to itself.
 */
export const policyEtag = (etag, reason) => {
  if (
    typeof etag !== "string" ||
    etag.length === 0 ||
    etag.length > maxEtagLength ||
    !base64Pattern.test(etag)
  ) {
    return fail(reason);
  }
  const bytes = Buffer.from(etag, "base64");
  if (bytes.length === 0 || bytes.toString("base64") !== etag) return fail(reason);
  return etag;
};
