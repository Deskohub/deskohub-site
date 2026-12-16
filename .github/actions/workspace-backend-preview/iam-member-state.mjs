// Alchemy stores a direct GCP.IAM.Member's resolved props unchanged as
// attributes. Call inside readStableRows so the generation is checked again
// under the same stage lease, including when a grant should be absent.
import { fail, hasExactKeys, isObject } from "./inventory-evidence.mjs";
import { checkResourceRow, listGeneration, noGrants, readObject } from "./preview-state.mjs";

const resourceType = "GCP.IAM.Member";
const memberKeys = ["kind", "name", "role", "member"];

const matchesGrant = (value, grant) =>
  isObject(value) &&
  hasExactKeys(value, memberKeys) &&
  memberKeys.every((key) => value[key] === grant[key]);

/** Pin the exact generation or the absence of this grant. */
export const readMemberRow = async ({ desired, accessToken, request }, { key, logicalId, grant }) => {
  const { bucket } = desired.resources.state;
  const generation = await listGeneration(request, accessToken, bucket, key);
  if (generation === undefined) return { key, identity: undefined };
  const row = await readObject(request, accessToken, bucket, key, generation);
  checkResourceRow(row, { logicalId, resourceType });
  if (!noGrants(row.bindings) || !matchesGrant(row.props, grant) || !matchesGrant(row.attr, grant)) {
    return fail("state-foreign");
  }
  return { key, identity: { generation } };
};
