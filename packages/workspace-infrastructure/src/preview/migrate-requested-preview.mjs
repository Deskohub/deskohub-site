// Offline only. Trusted code supplies the reviewed plan, the writer adapter
// and the decision. Never receive SQL or execute a checkout from a PR here.
import { isDeepStrictEqual, types } from "node:util";
import { verifyBuildAuthority } from "../../../../.github/actions/workspace-backend-preview/build-authority.mjs";
import { createLeaseReader } from "../../../../.github/actions/workspace-backend-preview/coordinator-reader.mjs";
import { unusedClosureDrain } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.mjs";
import { hexDigestPattern } from "../../../../.github/actions/workspace-backend-preview/immutable-record.mjs";
import {
  copyDataFields, distinctAccessTokens, unknown,
} from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { migrationEvidence } from "../../../../.github/actions/workspace-backend-preview/preview-migration-evidence.mjs";
import { readProbedPreview } from "./probed-preview.mjs";
import { previewWriterCheck } from "./verify-preview-migration.mjs";

const unverified = () => unknown("migration-unverified");
const digests = ["plan_digest", "before_digest", "after_digest"];
const data = (value, names) => types.isProxy(value) ? undefined : copyDataFields(value, names);

function migrationOptions(input, write) {
  const reader = ["plan", "accessToken", "readSchema"];
  const copy = data(input, [...reader, "apply", "authorize"]) ?? (!write && data(input, reader));
  if (!copy || typeof copy.readSchema !== "function" ||
      (write && (typeof copy.apply !== "function" || typeof copy.authorize !== "function"))) return;
  const plan = data(copy.plan, digests);
  if (!plan || !Object.values(plan).every(value => typeof value === "string" && hexDigestPattern.test(value))) return;
  return { ...copy, plan };
}

function migrationScope(proof, options, receiptAccessToken) {
  const { publication, context, demand, generation, stillPublished } = proof;
  const { env, request, credentials, workflowId, connectCoordinator } = context;
  const { desired } = demand.scope;
  const { claim } = publication;
  const tokens = [context.approvalAccessToken, context.sandboxAccessToken, context.changeAccessToken,
    context.progressAccessToken, credentials.GH_TOKEN, credentials.NEON_API_KEY, receiptAccessToken, options.accessToken];
  if (!distinctAccessTokens(tokens) || tokens.includes(credentials.VERCEL_CLIENT_SECRET) ||
      claim.workflow_sha === claim.head_sha || claim.run_attempt !== "1") return;
  const journal = { desired, request, accessToken: options.accessToken };
  const evidence = migrationEvidence(journal, publication, options.plan, generation);
  const authority = { workflowId, env, request, desired, githubToken: credentials.GH_TOKEN,
    readLease: createLeaseReader(connectCoordinator) };
  const { readSchema, authorize } = options;
  const { permission } = evidence;
  const active = async () =>
    await unusedClosureDrain({ desired, request, accessToken: receiptAccessToken }) &&
    isDeepStrictEqual(claim, await verifyBuildAuthority(authority)) && demand.stillRequested();
  const matches = async schema => {
    const sample = data(await readSchema(permission), ["writer_endpoint", "schema_digest"]);
    return sample?.writer_endpoint === permission.writer_endpoint && sample.schema_digest === schema;
  };
  const current = async (schema, needsApproval, checkHistory) =>
    await active() && await matches(schema) &&
    (!needsApproval || await authorize(permission) === true) &&
    await stillPublished() && await matches(schema) &&
    (!needsApproval || await authorize(permission) === true) &&
    (!checkHistory || await checkHistory()) && await active();
  return { ...evidence, current };
}

// The adapter asks at the point of mutation. It must compare the original
// schema in the same transaction. An unused or spent permission proves nothing.
async function applyOnce(scope, intent, apply) {
  const { permission, current, intentOnly } = scope;
  let spent = false;
  let open = true;
  let approved = false;
  const recheck = async () => {
    if (spent || !open) return false;
    spent = true;
    approved = await intentOnly(intent) &&
      await current(permission.before_digest, true, () => intentOnly(intent)) && open;
    return approved;
  };
  try {
    if (!await intentOnly(intent) || !await current(permission.before_digest, true)) return false;
    const answer = data(await apply(permission, recheck), ["writer_endpoint", ...digests]);
    return approved && answer?.writer_endpoint === permission.writer_endpoint &&
      digests.every(name => answer[name] === permission[name]);
  } finally {
    open = false;
  }
}

async function run(input, write) {
  const { migration, receiptAccessToken } = input;
  const options = migrationOptions(migration, write);
  if (!options) return unverified();
  const proof = await readProbedPreview(input, previewWriterCheck(input));
  if (proof?.state === "skipped") return proof;
  if (!proof) return unverified();
  const scope = migrationScope(proof, options, receiptAccessToken);
  if (!scope) return unverified();
  const { begin, current, finish, confirmed } = scope;
  const { before_digest, after_digest } = options.plan;
  let written;
  if (write) {
    const intent = await begin(() => current(before_digest, true));
    if (!intent || !await applyOnce(scope, intent, options.apply)) return unverified();
    const completion = await finish(intent, () => current(after_digest, true, () => scope.intentOnly(intent)));
    if (!completion) return unverified();
    written = { intent, completion };
  }
  if (!await confirmed(() => current(after_digest, false), written, proof.context)) return unverified();
  const { pr_number, head_sha } = proof.demand.requested;
  return { state: write ? "migrated" : "confirmed", pr_number, head_sha, generation: proof.generation };
}

export const migrateRequestedPreview = input => run(input, true).catch(unverified);
export const inspectRequestedMigration = input => run(input, false).catch(unverified);
