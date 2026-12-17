// Deployment retirement journal of one closed PR's on-demand Workspace preview.
//
// Before a protected controller removes the PR's Vercel preview deployments,
// it pins one plan of every deployment it found, at
// `deploymentPlanKey(environmentId)`. Before it removes one deployment, it
// records that intent at `deploymentRemovalKey(environmentId, deploymentId)`.
// Each record is written once with `ifGenerationMatch=0`, never replaced and
// never replayed: an ambiguous upload stays refused, and a later read finds
// whatever the bucket kept.
//
// The caller verifies all evidence, the actual authority, the expected
// identities and the relations between plan and intents; this module checks
// only their form and binds each record to the canonical desired environment,
// its PR, its head and, for an intent, the exact deployment. A record is
// accepted only as the sole original generation of its key, with no replaced
// or soft-deleted generation, pinned across metadata, content and listing, and
// only as exactly its canonical bytes. No provider message, body or credential
// leaves this module.
import { buildRecordScope } from "./build-record.mjs";
import {
  canonicalDeploymentPlan,
  canonicalDeploymentRemoval,
  decodeDeploymentPlan,
  decodeDeploymentRemoval,
  deploymentPlanKey,
  deploymentRemovalKey,
  maxDeploymentPlanBytes,
  maxDeploymentRemovalBytes,
} from "./deployment-retirement-record.mjs";
import { immutableJournal } from "./immutable-record.mjs";
import {
  createDeploymentPlanRecord,
  createDeploymentRemovalRecord,
  readDeploymentPlanHistory,
  readDeploymentRemovalHistory,
} from "./record-storage-write.mjs";
import { deploymentPattern } from "./target.mjs";

export { deploymentPlanKey, deploymentRemovalKey };

/** The binding every record of a canonical desired environment shares, else `undefined`. */
const environmentScope = (desired) => {
  const scope = buildRecordScope(desired);
  if (!scope) return undefined;
  return {
    bucket: scope.bucket,
    repositoryId: scope.repositoryId,
    prNumber: scope.prNumber,
    environmentId: scope.environmentId,
    headSha: scope.canonical.version.head_sha,
  };
};

const planScope = ({ desired }) => {
  const scope = environmentScope(desired);
  return scope && { ...scope, key: deploymentPlanKey(scope.environmentId) };
};

const removalScope = ({ desired, deploymentId }) => {
  if (typeof deploymentId !== "string" || !deploymentPattern.test(deploymentId)) return undefined;
  const scope = environmentScope(desired);
  return scope && { ...scope, key: deploymentRemovalKey(scope.environmentId, deploymentId), deploymentId };
};

const planJournal = immutableJournal({
  scopeOf: planScope,
  canonicalize: canonicalDeploymentPlan,
  decode: decodeDeploymentPlan,
  limit: maxDeploymentPlanBytes,
  create: createDeploymentPlanRecord,
  readHistory: readDeploymentPlanHistory,
});

const removalJournal = immutableJournal({
  scopeOf: removalScope,
  canonicalize: canonicalDeploymentRemoval,
  decode: decodeDeploymentRemoval,
  limit: maxDeploymentRemovalBytes,
  create: createDeploymentRemovalRecord,
  readHistory: readDeploymentRemovalHistory,
});

/**
 * Pins the environment's deployment retirement plan as the first and only
 * generation of its key, asking `authorize` once just before the upload.
 * Resolves to `{ state: "created", generation }` only after the stored bytes
 * read back exactly, pinned to that generation. Reasons: `invalid-input`,
 * `unverified`, `history-present`, `unauthorized`, `write-conflict`,
 * `write-unconfirmed`. Never retries and never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown,
 *   entry: unknown, authorize: unknown }} input
 * @returns {Promise<{ state: "created", generation: string } |
 *   { state: "refused", reason: string }>}
 */
export const writeDeploymentPlan = (input) => planJournal.write(input);

/**
 * Reads the environment's deployment retirement plan. Resolves to
 * `{ generation, createdAt, entry }` only for the canonical plan of this
 * environment, PR and head, stored as the sole original generation of its
 * key; to `undefined` on any doubt, including a missing plan. Never writes and
 * never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<{ generation: string, createdAt: string, entry: Record<string, unknown> } | undefined>}
 */
export const readDeploymentPlan = (input) => planJournal.read(input);

/**
 * Whether the state bucket, verified in the sandbox project, positively
 * reports no live, noncurrent or soft-deleted generation of the environment's
 * deployment retirement plan. Resolves to `false` on any doubt; never writes
 * and never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<boolean>}
 */
export const unusedDeploymentPlan = (input) => planJournal.unused(input);

/**
 * Records the removal intent of one exact deployment as the first and only
 * generation of its key, with the same authorization, readback and reasons as
 * `writeDeploymentPlan`. Never retries and never throws.
 * @param {{ desired: unknown, deploymentId: unknown, accessToken: unknown,
 *   request: unknown, entry: unknown, authorize: unknown }} input
 * @returns {Promise<{ state: "created", generation: string } |
 *   { state: "refused", reason: string }>}
 */
export const writeDeploymentRemoval = (input) => removalJournal.write(input);

/**
 * Reads the removal intent of one exact deployment. Resolves to
 * `{ generation, createdAt, entry }` only for the canonical intent of this
 * environment, PR, head and deployment, stored as the sole original
 * generation of its key; to `undefined` on any doubt. Never writes and never
 * throws.
 * @param {{ desired: unknown, deploymentId: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<{ generation: string, createdAt: string, entry: Record<string, string> } | undefined>}
 */
export const readDeploymentRemoval = (input) => removalJournal.read(input);

/**
 * Whether the state bucket, verified in the sandbox project, positively
 * reports no live, noncurrent or soft-deleted generation of one deployment's
 * removal intent. Resolves to `false` on any doubt; never writes and never
 * throws.
 * @param {{ desired: unknown, deploymentId: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<boolean>}
 */
export const unusedDeploymentRemoval = (input) => removalJournal.unused(input);
