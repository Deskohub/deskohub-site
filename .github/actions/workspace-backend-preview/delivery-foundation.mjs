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
// policy etags, no queue policy, the database secret and its policy while
// the database secret survives, and the settings secret, its policy and its
// initial version while the settings secret survives. Every row a completed
// step removed must be absent from the state on both listings. The lease is
// checked before the first and after the last read, and every key is listed
// again at the end.
//
// `verifyLiveDeliveryFoundation` is for a run that holds the Alchemy lease.
// It reads no state and no lease. It compares only the live cloud with a
// receipt of that same shape.
//
// Both prove live, for the same step: each surviving account's identity
// and exact direct policy; each retired account's NOT_FOUND; for each
// surviving foundation secret, its container, sole initial version (against
// both full listing and point read) and exact policy, and afterwards its
// NOT_FOUND; and both sandbox listings name exactly the surviving PR-owned
// accounts and secrets. Neither reads a payload, writes, follows a redirect
// or returns a provider message. Any doubt is `undefined` or `false`.
// Neither throws.
import { isDeepStrictEqual, types } from "node:util";
import {
  previewAccountLogicalIds,
  previewDeliveryGrantProps,
  previewDeploymentSecret,
  previewFoundationLogicalIds,
  previewFoundationSecrets,
  previewQueueLogicalIds,
  previewSandboxProject as project,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { isIamPolicyEtag } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";
import { readAccountRow, verifyLiveAccount } from "./account-inventory.mjs";
import {
  confirmInitialDatabaseVersion,
  confirmInitialSettingsVersion,
  databaseSecretScope,
  etagPattern,
  initialVersion,
  isSecretCreateTime,
  readInitialSettingsVersion,
  settingsSecretScope,
} from "./secret-version.mjs";
import { deliveryStage } from "./delivery-stage.mjs";
import {
  readPreviewDatabaseSecret,
  readPreviewSettingsSecret,
  verifyLiveDatabaseSecret,
  verifyLiveSettingsSecret,
} from "./environment-secret.mjs";
import { foundationGrants } from "./foundation-grants.mjs";
import { readMemberRow } from "./iam-member-state.mjs";
import { checkPolicyEnvelope, iamApi, readServiceAccountPolicy } from "./iam-policy.mjs";
import { verifyRemainingIdentities } from "./identity-residue.mjs";
import {
  accountUniqueIdPattern,
  copyDataFields,
  fail,
  hasExactKeys,
  isEmptyRecord,
  isObject,
  isPlainData,
  isString,
} from "./inventory-evidence.mjs";
import {
  checkLease,
  generationPattern,
  listGeneration,
  previewStageReader,
  previewStateKey,
} from "./preview-state.mjs";
import { readResource } from "./provider-read.mjs";

const reason = "delivery-foundation-unverified";
const roles = Object.freeze(Object.keys(previewAccountLogicalIds));
const secretPurposes = Object.freeze(Object.keys(previewFoundationSecrets));
const secretSpecs = Object.freeze({
  database: Object.freeze({
    purpose: "database",
    ...previewFoundationSecrets.database,
    scope: databaseSecretScope,
    readRow: readPreviewDatabaseSecret,
    verifyLive: verifyLiveDatabaseSecret,
    containerField: "database",
    policyField: "access",
    versionField: undefined,
  }),
  settings: Object.freeze({
    purpose: "settings",
    ...previewFoundationSecrets.settings,
    scope: settingsSecretScope,
    readRow: readPreviewSettingsSecret,
    verifyLive: verifyLiveSettingsSecret,
    containerField: "settings",
    policyField: "settingsAccess",
    versionField: "settingsVersion",
  }),
});
const secretByLogicalId = new Map(secretPurposes.map((purpose) => [secretSpecs[purpose].secret, secretSpecs[purpose]]));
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
  const survivingSecrets = secretPurposes.filter((purpose) => !removed.has(previewFoundationSecrets[purpose].secret));
  const retiredSecrets = secretPurposes.filter((purpose) => removed.has(previewFoundationSecrets[purpose].secret));
  const hasSecret = Object.fromEntries(secretPurposes.map((purpose) => [purpose, !removed.has(previewFoundationSecrets[purpose].secret)]));
  return {
    survivors,
    removed: [...removed],
    roles: stage.roles,
    retiredRoles: roles.filter((role) => removed.has(previewAccountLogicalIds[role])),
    survivingSecrets,
    retiredSecrets,
    hasSecret,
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

const checkBinding = (binding, expected, seen) => {
  if (!isObject(binding) || !hasExactKeys(binding, ["role", "members"]) ||
      !expected.has(binding.role) || seen.has(binding.role) || !Array.isArray(binding.members)) return fail(reason);
  seen.add(binding.role);
  const members = expected.get(binding.role);
  if (binding.members.length !== members.size || new Set(binding.members).size !== members.size ||
      !binding.members.every((member) => typeof member === "string" && members.has(member))) return fail(reason);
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
  for (const binding of bindings) checkBinding(binding, expected, seen);
  return isIamPolicyEtag(policy.etag) ? policy.etag : fail(reason);
};

/** `{ version: "1", createTime, etag }`, copied, or `undefined`. */
const copyCreated = (created) => {
  if (types.isProxy(created)) return undefined;
  const copy = copyDataFields(created, ["version", "createTime", "etag"]);
  if (!copy || copy.version !== initialVersion || !isSecretCreateTime(copy.createTime) ||
      !isString(copy.etag) || !etagPattern.test(copy.etag)) return undefined;
  return copy;
};

const allSecretGrantsSurvive = (plan) =>
  secretPurposes.every((purpose) => {
    const { secret, accessors } = previewFoundationSecrets[purpose];
    return plan.hasSecret[purpose] && plan.survivors.includes(secret) &&
      Object.values(accessors).every((id) => plan.survivors.includes(id));
  });

/** The reader, plan, secret scopes and initial database version, all checked before any request. */
const prepare = (options, afterStep, created, recordDeployment) => {
  if (types.isProxy(options)) return;
  const copy = copyDataFields(options, Object.hasOwn(options ?? {}, "now")
    ? ["desired", "accessToken", "request", "now"]
    : ["desired", "accessToken", "request"]);
  if (!copy || types.isProxy(copy.request) || (copy.now !== undefined && types.isProxy(copy.now))) return;
  const reader = previewStageReader(copy);
  const plan = deliveryPlan(afterStep);
  if (!reader || !plan ||
      Object.keys(reader.desired.resources.service_accounts).sort().join() !== [...roles].sort().join() ||
      secretPurposes.length !== Object.keys(secretSpecs).length ||
      !secretPurposes.every((purpose) => Object.hasOwn(secretSpecs, purpose))) return;
  const scopes = Object.fromEntries(secretPurposes.map((purpose) => [purpose, secretSpecs[purpose].scope(reader.desired)]));
  if (secretPurposes.some((purpose) => !scopes[purpose])) return;
  const version = plan.hasSecret.database ? copyCreated(created) : undefined;
  if (plan.hasSecret.database ? !version : created !== undefined) return;
  const secretIds = plan.survivingSecrets.map((purpose) => scopes[purpose].secretId);
  if (recordDeployment !== undefined) {
    // All foundation secrets and their reader grants must outlive the record.
    if (!allSecretGrantsSurvive(plan)) return;
    secretIds.push(previewDeploymentSecret(reader.desired.environment_id, recordDeployment).secretId);
  }
  return { reader, plan, scopes, version, secretIds };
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
 * direct policy etags, each surviving secret's policy etag, and when reading
 * before an apply while the settings secret survives, its verified initial version.
 */
const observeLive = async ({ reader, plan, scopes, version, secretIds }, expectedSettingsVersion) => {
  const { desired, accessToken, request } = reader;
  const source = { desired, accessToken, request };
  const accounts = desired.resources.service_accounts;
  const grants = survivingGrants(desired, plan);
  const readSecretPolicy = async (purpose) => {
    const scope = scopes[purpose];
    const policy = await readResource(request, accessToken,
      `${scope.url}:getIamPolicy?options.requestedPolicyVersion=3`, { reason });
    if (policy === undefined) return fail(reason);
    return [purpose, exactPolicyEtag(policy, expectedBindings(grants, "secretmanager.secret", `projects/${project}/secrets/${scope.secretId}`), { account: false })];
  };
  const [identities, policies, secretPolicies, databaseOk, settingsCheck, retired] = await settleAll([
    verifyRemainingIdentities(source, plan.roles.map((role) => accounts[role]), secretIds),
    settleAll(plan.roles.map(async (role) => {
      const name = `projects/${project}/serviceAccounts/${accounts[role]}`;
      const policy = await readServiceAccountPolicy(request, accessToken, accounts[role], reason);
      return exactPolicyEtag(policy, expectedBindings(grants, "iam.serviceAccount", name), { account: true });
    })),
    settleAll(plan.survivingSecrets.map(readSecretPolicy)),
    plan.hasSecret.database ? confirmInitialDatabaseVersion(source, version) : true,
    plan.hasSecret.settings
      ? (expectedSettingsVersion ? confirmInitialSettingsVersion(source, expectedSettingsVersion) : readInitialSettingsVersion(source))
      : undefined,
    settleAll([
      ...plan.retiredRoles.map((role) => readResource(request, accessToken, accountUrl(accounts[role]), { reason })),
      ...plan.retiredSecrets.map((purpose) => readResource(request, accessToken, scopes[purpose].url, { reason })),
    ]),
  ]);
  const settingsVersion = plan.hasSecret.settings && !expectedSettingsVersion ? copyCreated(settingsCheck) : undefined;
  const settingsOk = !plan.hasSecret.settings || (expectedSettingsVersion ? settingsCheck === true : settingsVersion !== undefined);
  if (identities !== true || databaseOk !== true || !settingsOk || !retired.every((value) => value === undefined)) return fail(reason);
  const accountPolicies = Object.fromEntries(plan.roles.map((role, index) => [role, policies[index]]));
  return {
    accountPolicies,
    secretPolicies: Object.fromEntries(secretPolicies),
    ...(settingsVersion ? { settingsVersion } : {}),
  };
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
    const secretSpec = secretByLogicalId.get(logicalId);
    if (secretSpec) {
      return { ...row, read: async () => {
        const secret = await secretSpec.readRow(reader);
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

const consistentAccessorParents = (identities) =>
  secretPurposes.every((purpose) => {
    const names = Object.values(previewFoundationSecrets[purpose].accessors)
      .filter((id) => identities.get(id) !== undefined)
      .map((id) => identities.get(id).name);
    return new Set(names).size <= 1;
  });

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
  // One secret output feeds both accessor grants for a given secret, so they name it alike.
  if (!consistentAccessorParents(identities)) return fail(reason);

  const after = await settleAll(rows.map(({ key }) => listGeneration(request, accessToken, state.bucket, key)));
  if (!after.every((generation, index) => generation === values[index].identity?.generation)) return fail("state-changing");
  await checkLease(lease);

  const generations = Object.fromEntries(plan.survivors.map((id) => [id, identities.get(id).generation]));
  const accounts = Object.fromEntries(plan.roles.map((role) => {
    const { generation, uniqueId } = identities.get(previewAccountLogicalIds[role]);
    return [role, { generation, uniqueId }];
  }));
  const evidence = { generations, accounts, accountPolicies: live.accountPolicies, queuePolicies: {} };
  for (const purpose of plan.survivingSecrets) {
    const { secret, containerField, policyField, versionField } = secretSpecs[purpose];
    const { generation, createTime, etag } = identities.get(secret);
    evidence[containerField] = { generation, createTime, etag };
    evidence[policyField] = live.secretPolicies[purpose];
    if (versionField) evidence[versionField] = live.settingsVersion;
  }
  return evidence;
};

/**
 * Private teardown evidence of the surviving foundation after `afterStep`.
 * `created` is the database secret's initial version from
 * `readInitialDatabaseVersion` while the database secret survives, and
 * exactly `undefined` after `database-secret`.
 * @param {{ desired: object, accessToken: string, request: typeof fetch, now?: () => number }} reader
 * @param {string | null} afterStep
 * @param {{ version: "1", createTime: string, etag: string } | undefined} created
 * @param {string} [recordDeployment]
 * @returns {Promise<{
 *   generations: Record<string, string>,
 *   accounts: Record<string, { generation: string, uniqueId: string }>,
 *   accountPolicies: Record<string, string>,
 *   queuePolicies: {},
 *   database?: { generation: string, createTime: string, etag: string },
 *   access?: string,
 *   settings?: { generation: string, createTime: string, etag: string },
 *   settingsAccess?: string,
 *   settingsVersion?: { version: "1", createTime: string, etag: string },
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

const validAccountReceipt = ({ generations, accounts, accountPolicies }, plan) => {
  if (!isObject(accounts) || !hasExactKeys(accounts, plan.roles) ||
      !isObject(accountPolicies) || !hasExactKeys(accountPolicies, plan.roles)) return false;
  for (const role of plan.roles) {
    const account = accounts[role];
    if (!isObject(account) || !hasExactKeys(account, ["generation", "uniqueId"]) ||
        account.generation !== generations[previewAccountLogicalIds[role]] ||
        typeof account.uniqueId !== "string" || !accountUniqueIdPattern.test(account.uniqueId) ||
        !isIamPolicyEtag(accountPolicies[role])) return false;
  }
  return new Set(plan.roles.map((role) => accounts[role].uniqueId)).size === plan.roles.length;
};

const validSecretReceipt = (value, plan) =>
  plan.survivingSecrets.every((purpose) => {
    const { secret, containerField, policyField, versionField } = secretSpecs[purpose];
    const container = value[containerField];
    const policy = value[policyField];
    if (!isObject(container) || !hasExactKeys(container, ["generation", "createTime", "etag"]) ||
        container.generation !== value.generations[secret] || !isSecretCreateTime(container.createTime) ||
        !isString(container.etag) || !etagPattern.test(container.etag) || !isIamPolicyEtag(policy)) return false;
    return !versionField || copyCreated(value[versionField]) !== undefined;
  });

/** A copy of `receipt` when it has exactly the shape `plan` leaves, or `undefined`. */
const copyReceipt = (receipt, plan) => {
  if (!isObject(receipt) || !isPlainData(receipt)) return;
  const value = structuredClone(receipt);
  const keys = [
    "generations", "accounts", "accountPolicies", "queuePolicies",
    ...plan.survivingSecrets.flatMap((purpose) => {
      const { containerField, policyField, versionField } = secretSpecs[purpose];
      return versionField ? [containerField, policyField, versionField] : [containerField, policyField];
    }),
  ];
  if (!hasExactKeys(value, keys) || !isEmptyRecord(value.queuePolicies)) return;
  const { generations } = value;
  if (!isObject(generations) || !hasExactKeys(generations, plan.survivors) ||
      !plan.survivors.every((id) => isString(generations[id]) && generationPattern.test(generations[id]))) return;
  if (!validAccountReceipt(value, plan) || !validSecretReceipt(value, plan)) return;
  return value;
};

/**
 * Whether the live foundation is still exactly `receipt` after `afterStep`,
 * for a run that holds the stage's Alchemy lease. Reads no state, lease or
 * payload. `true` only when every surviving account keeps its unique ID and
 * policy etag, every retired account and retired secret read as NOT_FOUND,
 * and every surviving secret keeps its container, sole initial version and
 * policy etag. Never throws.
 * @param {{ desired: object, accessToken: string, request: typeof fetch, now?: () => number }} reader
 * @param {string | null} afterStep
 * @param {{ version: "1", createTime: string, etag: string } | undefined} created
 * @param {unknown} receipt
 * @param {string} [recordDeployment]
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
        ...plan.survivingSecrets.map((purpose) => {
          const { containerField, verifyLive } = secretSpecs[purpose];
          const { createTime, etag } = expected[containerField];
          return verifyLive(source, { createTime, etag });
        }),
      ]),
      observeLive(prepared, expected.settingsVersion),
    ]);
    return isDeepStrictEqual(live.accountPolicies, expected.accountPolicies) &&
      plan.survivingSecrets.every((purpose) => live.secretPolicies[purpose] === expected[secretSpecs[purpose].policyField]);
  } catch {
    return false;
  }
};
