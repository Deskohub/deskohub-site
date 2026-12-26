// Alchemy stores a direct GCP.IAM.Member's resolved props unchanged as
// attributes. Call inside readStableRows so the generation is checked again
// under the same stage lease, including when a grant should be absent.
import { fail, hasExactKeys, isObject, sameDistinctValues } from "./inventory-evidence.mjs";
import { checkResourceRow, listGeneration, noGrants, readObject } from "./preview-state.mjs";

const resourceType = "GCP.IAM.Member";
const memberKeys = ["kind", "name", "role", "member"];

export const matchesGrant = (value, grant) =>
  isObject(value) &&
  hasExactKeys(value, memberKeys) &&
  memberKeys.every((key) => value[key] === grant[key]);

// Match both props and attributes against one grant in the same generation.
// Secret Manager can spell the project in its name as an ID or a number.
export const readMemberRow = async ({ desired, accessToken, request }, { key, logicalId, grant, grants = [grant], downstream }) => {
  const { bucket } = desired.resources.state;
  const generation = await listGeneration(request, accessToken, bucket, key);
  if (generation === undefined) return { key, identity: undefined };
  const row = await readObject(request, accessToken, bucket, key, generation);
  checkResourceRow(row, { logicalId, resourceType });
  const match = grants.find((choice) => matchesGrant(row.props, choice) && matchesGrant(row.attr, choice));
  if (downstream !== undefined && !sameDistinctValues(row.downstream, downstream)) return fail("state-foreign");
  if (!noGrants(row.bindings) || !match) return fail("state-foreign");
  return { key, identity: { generation, name: match.name } };
};
