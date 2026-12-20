// The trusted controller can apply an approved plan. The E2E handoff
// gets only the plan digests, a journal reader and a schema reader.
import { types } from "node:util";
import { hexDigestPattern } from "./immutable-record.mjs";
import { copyDataFields } from "./inventory-evidence.mjs";

const digests = ["plan_digest", "before_digest", "after_digest"];
const reader = ["plan", "accessToken", "readSchema"];
const data = (value, names) => types.isProxy(value) ? undefined : copyDataFields(value, names);

function checked(input) {
  if (!input || typeof input.readSchema !== "function") return;
  const plan = data(input.plan, digests);
  if (!plan || !Object.values(plan).every(value => typeof value === "string" && hexDigestPattern.test(value))) return;
  return { ...input, plan };
}

export const migrationReader = input => checked(data(input, reader));

export function migrationOptions(input, write) {
  const full = data(input, [...reader, "apply", "authorize"]);
  if (!full) return write ? undefined : migrationReader(input);
  if (write && (typeof full.apply !== "function" || typeof full.authorize !== "function")) return;
  return checked(full);
}

export async function matchesPreviewSchema(readSchema, permission, digest) {
  const sample = data(await readSchema(permission), ["writer_endpoint", "schema_digest"]);
  return sample?.writer_endpoint === permission.writer_endpoint && sample.schema_digest === digest;
}

export function matchesMigrationResult(answer, permission) {
  const result = data(answer, ["writer_endpoint", ...digests]);
  return result?.writer_endpoint === permission.writer_endpoint &&
    digests.every(name => result[name] === permission[name]);
}
