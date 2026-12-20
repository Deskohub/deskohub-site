// Read-only evidence of what a closed, drained preview's foundation still
// holds while teardown retires its delivery one step at a time.
//
// The steps are `previewDeliverySteps`. `afterStep` is `null` for the stage
// after every queue, direct publisher and both admission grants are gone
// and before the first delivery step, or else the ID of the LAST COMPLETED
// step. The surviving foundation rows are the non-queue foundation rows no
// completed step removed. Nothing else decides them.
//
// `readDeliveryFoundation` reads the per-PR Alchemy stage under an idle
// lease and returns the shape `readPreviewFoundation` gives once the queues
// are gone: surviving row generations, surviving accounts, their direct
// policy etags, no queue policy, and the database secret and its policy
// while the secret survives. Every row a completed step removed must be
// absent from the state on both listings. The lease is checked before the
// first and after the last read, and every key is listed again at the end.
//
// `verifyLiveDeliveryFoundation` is for a run that holds the Alchemy lease.
// It reads no state and no lease. It compares only the live cloud with a
// receipt of that same shape.
//
// Both prove live, for the same step: each surviving account's identity
// and exact direct policy; each retired account's NOT_FOUND; while the
// secret survives, its container, sole initial version and exact policy,
// and afterwards its NOT_FOUND; and both sandbox listings name exactly the
// surviving PR-owned accounts and secret. Neither reads a payload, writes,
// follows a redirect or returns a provider message. Any doubt is
// `undefined` or `false`. Neither throws.
import { deliveryStage } from "./delivery-stage.mjs";
import { isDeepStrictEqual } from "node:util";
import {
  previewAccountLogicalIds,
  previewDatabaseSecretLogicalIds,
  previewDeliveryGrantProps,
  previewDeploymentSecret,
  previewFoundationLogicalIds,
  previewQueueLogicalIds,
  previewSandboxProject as project,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { isIamPolicyEtag } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";
import { readAccountRow, verifyLiveAccount } from "./account-inventory.mjs";
import { readPreviewDatabaseSecret, verifyLiveDatabaseSecret } from "./environment-secret.mjs";
import {
  confirmInitialDatabaseVersion, databaseSecretScope, etagPattern, initialVersion, isSecretCreateTime,
} from "./database-version.mjs";
import { foundationGrants } from "./foundation-grants.mjs";
import { checkPolicyEnvelope, iamApi, readServiceAccountPolicy } from "./iam-policy.mjs";
import { readMemberRow } from "./iam-member-state.mjs";
import { verifyRemainingIdentities } from "./identity-residue.mjs";
import {
  accountUniqueIdPattern, copyDataFields, fail, hasExactKeys, isEmptyRecord, isObject, isString,
} from "./inventory-evidence.mjs";
import {
  checkLease, generationPattern, listGeneration, previewStageReader, previewStateKey,
} from "./preview-state.mjs";
import { readResource } from "./provider-read.mjs";

const reason = "delivery-foundation-unverified";
const roles = Object.freeze(Object.keys(previewAccountLogicalIds));
const secretLogicalId = previewDatabaseSecretLogicalIds.secret;
const queueIds = new Set(Object.values(previewQueueLogicalIds));
const foundationRowIds = Object.freeze(previewFoundationLogicalIds.filter((id) => !queueIds.has(id)));

/**
 * The surviving foundation after `afterStep`, or `undefined` for anything
 * but `null` or a canonical step ID.
 */
const deliveryPlan = (afterStep) => {
  const stage = deliveryStage(afterStep);
  if (!stage) return;
  const { removed } = stage;
  const survivors = foundationRowIds.filter((id) => !removed.has(id));
  return {
    survivors,
    removed: [...removed],
    roles: stage.roles,
    retiredRoles: roles.filter((role) => removed.has(previewAccountLogicalIds[role])),
    secret: !removed.has(secretLogicalId),
  };
};

/**
 * Each surviving grant row's exact props, from the declaration. A secret
 * accessor is listed under its project ID spelling only.
 */
const survivingGrants = (desired, plan) => {
  const kept = new Set(plan.survivors);
  return previewDeliveryGrantProps(desired.resources, project).filter(({ logicalId }) => kept.has(logicalId));
};

/** Role to member set, for every surviving grant of `kind` on `name`. */
const expectedBindings = (grants, kind, name) => {
  const bindings = new Map();
  for (const { props } of grants) {
    if (props.kind !== kind || props.name !== name) continue;
    const members = bindings.get(props.role) ?? new Set();
    members.add(props.member);
    bindings.set(props.role, members);
  }
  return bindings;
};

/**
 * Exactly `expected`: one unconditional binding per role, each naming
 * exactly its members once. A version-zero policy passes only an account.
 */
const exactPolicyEtag = (policy, expected, { account }) => {
  checkPolicyEnvelope(policy, reason);
  if (!account && policy.version === 0) return fail(reason);
  const bindings = policy.bindings ?? [];
  if (bindings.length !== expected.size) return fail(reason);
  const seen = new Set();
  for (const binding of bindings) {
    if (!isObject(binding) || !hasExactKeys(binding, ["role", "members"]) ||
        !expected.has(binding.role) || seen.has(binding.role) || !Array.isArray(binding.members)) return fail(reason);
    seen.add(binding.role);
    const members = expected.get(binding.role);
    if (binding.members.length !== members.size || new Set(binding.members).size !== members.size ||
        !binding.members.every((member) => typeof member === "string" && members.has(member))) return fail(reason);
  }
  return isIamPolicyEtag(policy.etag) ? policy.etag : fail(reason);
};

/** `{ version: "1", createTime, etag }`, copied, or `undefined`. */
const copyCreated = (created) => {
  const copy = copyDataFields(created, ["version", "createTime", "etag"]);
  if (!copy || copy.version !== initialVersion || !isSecretCreateTime(copy.createTime) ||
      !isString(copy.etag) || !etagPattern.test(copy.etag)) return undefined;
  return copy;
};

/** The reader, plan and initial version, all checked before any request. */
const prepare = (options, afterStep, created, recordDeployment) => {
  const copy = copyDataFields(options, Object.hasOwn(options ?? {}, "now")
    ? ["desired", "accessToken", "request", "now"]
    : ["desired", "accessToken", "request"]);
  const reader = copy && previewStageReader(copy);
  const plan = deliveryPlan(afterStep);
  if (!reader || !plan ||
      Object.keys(reader.desired.resources.service_accounts).sort().join() !== [...roles].sort().join()) return;
  const scope = databaseSecretScope(reader.desired);
  if (!scope) return;
  if (!plan.secret) return created === undefined && recordDeployment === undefined ? { reader, plan, scope } : undefined;
  const version = copyCreated(created);
  if (!version) return;
  const secretIds = [scope.secretId];
  if (recordDeployment !== undefined) {
    // All service accounts and database readers must outlive the record.
    if (!Object.values(previewDatabaseSecretLogicalIds.accessors).every((id) => plan.survivors.includes(id))) return;
    secretIds.push(previewDeploymentSecret(reader.desired.environment_id, recordDeployment).secretId);
  }
  return { reader, plan, scope, version, secretIds };
};

const accountUrl = (email) => `${iamApi}/projects/${project}/serviceAccounts/${encodeURIComponent(email)}`;

/** Settle every read before judging, so no request outlives the call. */
const settleAll = async (reads) => {
  const settled = await Promise.allSettled(reads);
  if (!settled.every(({ status }) => status === "fulfilled")) return fail(reason);
  return settled.map(({ value }) => value);
};

/**
 * Live checks shared by both entry points. Returns the surviving accounts'
 * direct policy etags and, while the secret survives, its policy etag.
 */
const observeLive = async ({ reader, plan, scope, version, secretIds = [] }) => {
  const { desired, accessToken, request } = reader;
  const source = { desired, accessToken, request };
  const accounts = desired.resources.service_accounts;
  const grants = survivingGrants(desired, plan);
  const secretPolicy = async () => {
    const policy = await readResource(request, accessToken,
      `${scope.url}:getIamPolicy?options.requestedPolicyVersion=3`, { reason });
    if (policy === undefined) return fail(reason);
    return exactPolicyEtag(policy, expectedBindings(grants, "secretmanager.secret", `projects/${project}/secrets/${scope.secretId}`), { account: false });
  };
  const [identities, policies, access, initial, retired] = await settleAll([
    verifyRemainingIdentities(source, plan.roles.map((role) => accounts[role]), secretIds),
    Promise.all(plan.roles.map(async (role) => {
      const name = `projects/${project}/serviceAccounts/${accounts[role]}`;
      const policy = await readServiceAccountPolicy(request, accessToken, accounts[role], reason);
      return exactPolicyEtag(policy, expectedBindings(grants, "iam.serviceAccount", name), { account: true });
    })),
    plan.secret ? secretPolicy() : undefined,
    plan.secret ? confirmInitialDatabaseVersion(source, version) : true,
    Promise.all([
      ...plan.retiredRoles.map((role) => readResource(request, accessToken, accountUrl(accounts[role]), { reason })),
      ...(plan.secret ? [] : [readResource(request, accessToken, scope.url, { reason })]),
    ]),
  ]);
  if (identities !== true || initial !== true || !retired.every((value) => value === undefined)) return fail(reason);
  const accountPolicies = Object.fromEntries(plan.roles.map((role, index) => [role, policies[index]]));
  return plan.secret ? { accountPolicies, access } : { accountPolicies };
};

/** One state row's reader for `plan`: present and exact, or absent. */
const rowReaders = (reader, plan) => {
  const { desired, accessToken, request } = reader;
  const { bucket } = desired.resources.state;
  const key = (logicalId) => previewStateKey(desired.environment_id, logicalId);
  const grants = new Map(foundationGrants(desired).map((grant) => [grant.logicalId, grant]));
  const roleOf = new Map(roles.map((role) => [previewAccountLogicalIds[role], role]));
  const present = plan.survivors.map((logicalId) => {
    const row = { logicalId, key: key(logicalId) };
    if (roleOf.has(logicalId)) {
      return { ...row, read: () => readAccountRow({ ...reader, role: roleOf.get(logicalId) }) };
    }
    if (logicalId === secretLogicalId) {
      return { ...row, read: async () => {
        const secret = await readPreviewDatabaseSecret(reader);
        return secret ? { key: row.key, identity: secret } : fail(reason);
      } };
    }
    const grant = grants.get(logicalId);
    if (!grant) return fail("contract-invalid");
    return { ...row, read: async () => {
      const value = await readMemberRow(reader, { ...grant, key: row.key });
      return value.identity ? value : fail(reason);
    } };
  });
  const absent = plan.removed.map((logicalId) => {
    const row = { logicalId, key: key(logicalId) };
    return { ...row, read: async () => {
      if (await listGeneration(request, accessToken, bucket, row.key) !== undefined) return fail("state-retained");
      return { key: row.key, identity: undefined };
    } };
  });
  return [...present, ...absent];
};

const readStage = async (prepared) => {
  const { reader, plan } = prepared;
  const { desired, accessToken, request } = reader;
  const { state } = desired.resources;
  const lease = { ...reader, state };
  const rows = rowReaders(reader, plan);
  if (new Set(rows.map(({ key }) => key)).size !== rows.length) return fail("contract-invalid");

  await checkLease(lease);
  const [values, live] = await settleAll([
    settleAll(rows.map(({ read }) => read())),
    observeLive(prepared),
  ]);
  const identities = new Map(rows.map(({ logicalId }, index) => [logicalId, values[index].identity]));
  const uniqueIds = plan.roles.map((role) => identities.get(previewAccountLogicalIds[role]).uniqueId);
  if (new Set(uniqueIds).size !== uniqueIds.length) return fail(reason);
  // One secret output feeds both accessor grants, so they name it alike.
  const accessorNames = Object.values(previewDatabaseSecretLogicalIds.accessors)
    .filter((id) => identities.has(id) && identities.get(id) !== undefined).map((id) => identities.get(id).name);
  if (new Set(accessorNames).size > 1) return fail(reason);

  const after = await settleAll(rows.map(({ key }) => listGeneration(request, accessToken, state.bucket, key)));
  if (!after.every((generation, index) => generation === values[index].identity?.generation)) return fail("state-changing");
  await checkLease(lease);

  const generations = Object.fromEntries(plan.survivors.map((id) => [id, identities.get(id).generation]));
  const accounts = Object.fromEntries(plan.roles.map((role) => {
    const { generation, uniqueId } = identities.get(previewAccountLogicalIds[role]);
    return [role, { generation, uniqueId }];
  }));
  const evidence = { generations, accounts, accountPolicies: live.accountPolicies, queuePolicies: {} };
  if (!plan.secret) return evidence;
  const { generation, createTime, etag } = identities.get(secretLogicalId);
  return { ...evidence, database: { generation, createTime, etag }, access: live.access };
};

/**
 * Private teardown evidence of the surviving foundation after `afterStep`.
 * `created` is the secret's initial version from `readInitialDatabaseVersion`
 * while the secret survives, and exactly `undefined` after its step.
 * @param {{ desired: object, accessToken: string, request: typeof fetch, now?: () => number }} reader
 * @param {string | null} afterStep
 * @param {{ version: "1", createTime: string, etag: string } | undefined} created
 * @returns {Promise<{
 *   generations: Record<string, string>,
 *   accounts: Record<string, { generation: string, uniqueId: string }>,
 *   accountPolicies: Record<string, string>,
 *   queuePolicies: {},
 *   database?: { generation: string, createTime: string, etag: string },
 *   access?: string,
 * } | undefined>}
 */
export const readDeliveryFoundation = async (reader, afterStep, created, recordDeployment) => {
  try {
    const prepared = prepare(reader, afterStep, created, recordDeployment);
    return prepared ? await readStage(prepared) : undefined;
  } catch {
    return undefined;
  }
};

/** A copy of `receipt` when it has exactly the shape `plan` leaves, or `undefined`. */
const copyReceipt = (receipt, plan) => {
  const value = structuredClone(receipt);
  const keys = ["generations", "accounts", "accountPolicies", "queuePolicies", ...(plan.secret ? ["database", "access"] : [])];
  if (!isObject(value) || !hasExactKeys(value, keys) || !isEmptyRecord(value.queuePolicies)) return;
  const { generations, accounts, accountPolicies } = value;
  if (!isObject(generations) || !hasExactKeys(generations, plan.survivors) ||
      !plan.survivors.every((id) => isString(generations[id]) && generationPattern.test(generations[id]))) return;
  if (!isObject(accounts) || !hasExactKeys(accounts, plan.roles) ||
      !isObject(accountPolicies) || !hasExactKeys(accountPolicies, plan.roles)) return;
  for (const role of plan.roles) {
    const account = accounts[role];
    if (!isObject(account) || !hasExactKeys(account, ["generation", "uniqueId"]) ||
        account.generation !== generations[previewAccountLogicalIds[role]] ||
        typeof account.uniqueId !== "string" || !accountUniqueIdPattern.test(account.uniqueId) ||
        !isIamPolicyEtag(accountPolicies[role])) return;
  }
  if (new Set(plan.roles.map((role) => accounts[role].uniqueId)).size !== plan.roles.length) return;
  if (!plan.secret) return value;
  const { database, access } = value;
  if (!isObject(database) || !hasExactKeys(database, ["generation", "createTime", "etag"]) ||
      database.generation !== generations[secretLogicalId] || !isSecretCreateTime(database.createTime) ||
      !isString(database.etag) || !etagPattern.test(database.etag) || !isIamPolicyEtag(access)) return;
  return value;
};

/**
 * Whether the live foundation is still exactly `receipt` after `afterStep`,
 * for a run that holds the stage's Alchemy lease. Reads no state, lease or
 * payload. `true` only when every surviving account keeps its unique ID and
 * policy etag, every retired account and, after its step, the secret read
 * as NOT_FOUND, and the surviving secret keeps its container, sole initial
 * version `created` and policy etag. Never throws.
 * @param {{ desired: object, accessToken: string, request: typeof fetch, now?: () => number }} reader
 * @param {string | null} afterStep
 * @param {{ version: "1", createTime: string, etag: string } | undefined} created
 * @param {unknown} receipt
 * @returns {Promise<boolean>}
 */
export const verifyLiveDeliveryFoundation = async (reader, afterStep, created, receipt, recordDeployment) => {
  try {
    const prepared = prepare(reader, afterStep, created, recordDeployment);
    const expected = prepared && copyReceipt(receipt, prepared.plan);
    if (!expected) return false;
    const { plan } = prepared;
    const source = { desired: prepared.reader.desired, accessToken: prepared.reader.accessToken, request: prepared.reader.request };
    const [, live] = await settleAll([
      settleAll([
        ...plan.roles.map((role) => verifyLiveAccount(source, role, expected.accounts[role].uniqueId)),
        ...(plan.secret ? [verifyLiveDatabaseSecret(source, {
          createTime: expected.database.createTime, etag: expected.database.etag,
        })] : []),
      ]),
      observeLive(prepared),
    ]);
    return isDeepStrictEqual(live.accountPolicies, expected.accountPolicies) &&
      (!plan.secret || live.access === expected.access);
  } catch {
    return false;
  }
};
