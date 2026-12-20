// The approved rollout supplies a record target, never a secret name,
// member, policy document or payload. A later frontend admission does not
// need the version writer or the container creator.
import { isDeepStrictEqual, types } from "node:util";
import * as Redacted from "effect/Redacted";
import {
  previewAccountLogicalIds,
  previewEnvironmentSecretId,
  previewRecordPlan,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { ownDataFields } from "@deskohub/workspace-cloud-run/data-fields";
import { readPreviewAccountIdentities } from "../../../../.github/actions/workspace-backend-preview/account-inventory.mjs";
import { unstartedDeploymentBinding } from "../../../../.github/actions/workspace-backend-preview/deployment-binding-evidence.mjs";
import { readPreviewRecordStage } from "../../../../.github/actions/workspace-backend-preview/deployment-stage.mjs";
import {
  heldPreviewDeploymentSecret,
  verifyLiveDeploymentContainer,
} from "../../../../.github/actions/workspace-backend-preview/environment-secret.mjs";
import { verifyRemainingIdentities } from "../../../../.github/actions/workspace-backend-preview/identity-residue.mjs";
import {
  accountUniqueIdPattern,
  copyDataFields,
  denseDataArray,
  distinctAccessTokens,
  evidenceDigest,
  hasExactKeys,
  hasStringFields,
  isPlainData,
  unknown,
} from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { generationPattern } from "../../../../.github/actions/workspace-backend-preview/preview-state.mjs";
import { applyPreviewRecord } from "./preview-record-deploy.ts";
import {
  confirmedRecordVersion,
  installPreviewRecordVersion,
  previewInstallationScope,
} from "./preview-record-installation.mjs";
import { updatedRuntimeRecord } from "./preview-runtime-record.ts";

const blocked = () => unknown("deployment-binding-unverified");
const grant = ["installation", "stage", "deployments", "stateAccessToken", "grantAccessToken"];
const create = [...grant, "containerAccessToken"];

// Fail before contacting the journal for a prior stage that could never
// describe this operation. A matching shape still needs a fresh read.
function consistentStage(stage, plan) {
  if (!copyDataFields(stage, ["accounts", "generations", "records"])) return false;
  const { accounts, generations, records } = stage;
  if (
    !copyDataFields(accounts, Object.keys(previewAccountLogicalIds)) ||
    !hasStringFields(generations, plan.logicalIds) ||
    !Object.values(generations).every((generation) => generationPattern.test(generation)) ||
    !Object.values(accounts).every(
      (row) =>
        hasStringFields(row, ["uniqueId", "generation"]) &&
        generationPattern.test(row.generation) &&
        accountUniqueIdPattern.test(row.uniqueId)
    )
  )
    return false;
  return (
    denseDataArray(records, plan.records.length)?.length === plan.records.length &&
    records.every(({ deploymentId, phase, secret }, index) => {
      const expected = plan.records[index];
      const { logicalIds } = expected.identity;
      return (
        deploymentId === expected.deploymentId &&
        phase === expected.phase &&
        secret.generation === generations[logicalIds.secret] &&
        hasExactKeys(
          secret.grants,
          expected.readers.map((role) => logicalIds[role])
        ) &&
        Object.entries(secret.grants).every(([key, pin]) => generations[key] === pin)
      );
    })
  );
}

function snapshot(input, initial) {
  const data = !types.isProxy(input) && copyDataFields(input, initial ? create : grant);
  if (!data || !isPlainData(data.deployments) || !isPlainData(data.stage) || types.isProxy(data.installation))
    return;
  const installation = ownDataFields(data.installation);
  if (!installation || typeof installation.authorize !== "function" || !isPlainData(installation.bindings))
    return;
  const { stateAccessToken, grantAccessToken, containerAccessToken } = data;
  const credentials = [stateAccessToken, grantAccessToken];
  if (initial) credentials.push(containerAccessToken);
  if (!credentials.every((token) => Redacted.isRedacted(token))) return;
  const { authorize, ...read } = installation;
  const deploymentId = read.bindings.approval.vercel_deployment_id;
  if (!denseDataArray(data.deployments, 2)) return;
  const previous = structuredClone(data.deployments);
  const newest = { deploymentId, phase: initial ? "empty" : "services" };
  if (!initial && !isDeepStrictEqual(previous.pop(), newest)) return;
  if (previous.length > 1 || previous.some((entry) => entry.phase !== "services")) return;
  const deployments = [...previous, newest];
  const scope = previewInstallationScope(
    {
      installation: initial ? installation : read,
      deployments,
      stage: data.stage,
      ...(initial ? { stateAccessToken } : {}),
    },
    initial
  );
  if (!scope) return;
  const { source, reader, stage, prNumber } = scope;
  const tokens = [
    source.bindingJournalToken,
    source.sandboxAccessToken,
    ...credentials.map((token) => Redacted.value(token)),
  ];
  if (initial) tokens.push(source.versionAccessToken);
  if (!distinctAccessTokens(tokens)) return;
  if (!consistentStage(stage, previewRecordPlan(prNumber, data.deployments))) return;
  const plan = previewRecordPlan(prNumber, deployments);
  const { identity } = plan.records.at(-1);
  return {
    reader,
    stage,
    prNumber,
    deploymentId,
    previous,
    identity,
    authorize,
    source,
    stateAccessToken,
    grantAccessToken,
    containerAccessToken,
  };
}

const declarations = ({ previous, deploymentId }, phase) =>
  phase ? [...previous, { deploymentId, phase }] : previous;
const observe = (scope, phase) =>
  readPreviewRecordStage({ ...scope.reader, deployments: declarations(scope, phase) });

// While the new row is being written, verify everything outside that
// transaction. The state store checks all of the record-row generations,
// the creating marker and the executing holder immediately before writing.
async function matchingInventory(scope, stage, creating, owned, policy) {
  const { reader, previous, identity, deploymentId } = scope;
  const { desired } = reader;
  const secrets = [
    previewEnvironmentSecretId(desired.environment_id, "database"),
    ...previewRecordPlan(scope.prNumber, previous).records.map((record) => record.identity.secretId),
  ];
  if (!creating) secrets.push(identity.secretId);
  if (
    !(await owned()) ||
    !isDeepStrictEqual(stage.accounts, await readPreviewAccountIdentities(reader)) ||
    !(await verifyRemainingIdentities(reader, Object.values(desired.resources.service_accounts), secrets))
  )
    return false;
  if (previous.length) {
    const { deployments: _deployments, ...access } = reader;
    const secret = await heldPreviewDeploymentSecret({ ...access, ...previous[0] });
    if (!secret || !isDeepStrictEqual(secret, stage.records[0].secret)) return false;
  }
  if (
    !creating &&
    !(await verifyLiveDeploymentContainer(reader, deploymentId, stage.records.at(-1).secret, policy))
  )
    return false;
  return owned();
}

const evidence = (scope, stage, phase, same) =>
  confirmedRecordVersion({
    source: scope.source,
    reader: { ...scope.reader, deployments: declarations(scope, phase) },
    stage,
    deploymentId: scope.deploymentId,
    same: same ?? (async () => isDeepStrictEqual(stage, await observe(scope, phase))),
  });

async function apply(scope, stage, phase, start, proof) {
  const { prNumber, identity, stateAccessToken, source, authorize, previous } = scope;
  const creating = phase === "empty";
  const before = creating ? undefined : phase === "frontend" ? "services" : "empty";
  const grants = phase === "services" ? ["api", "worker"] : ["frontend"];
  const target = new Map((creating ? ["secret"] : grants).map((key) => [identity.logicalIds[key], key]));
  const stage_digest = evidenceDigest(stage);
  const valid = async (same) => {
    if (creating)
      return (await source.stillCurrent(start.identity)) === true && (await start.unused()) && (await same());
    return isDeepStrictEqual(proof, await evidence(scope, stage, before, same));
  };
  if (!(await valid(async () => isDeepStrictEqual(stage, await observe(scope, before))))) return;
  const result = await applyPreviewRecord({
    prNumber,
    stateAccessToken,
    request: source.request,
    generations: stage.generations,
    deployments: declarations(scope, phase),
    accessToken: creating ? scope.containerAccessToken : scope.grantAccessToken,
    ...(creating ? {} : { policyEtag: stage.records.at(-1).secret.policyEtag }),
    authorize: async (logical_id, owned, policy) => {
      const role = target.get(logical_id);
      const same = () => matchingInventory(scope, stage, creating, owned, policy);
      if (!role || !(await valid(same))) return false;
      target.delete(logical_id);
      const operation = creating ? "container" : role;
      const decision = Object.freeze({ ...start.identity, operation, logical_id, stage_digest });
      return (await authorize(decision)) === true && (await valid(same)) && (await owned());
    },
  });
  if (!result || target.size) return;
  const after = await observe(scope, phase);
  if (
    !after ||
    !isDeepStrictEqual(result.generations, after.generations) ||
    !isDeepStrictEqual(stage.accounts, after.accounts) ||
    !isDeepStrictEqual(stage.records.slice(0, previous.length), after.records.slice(0, previous.length))
  )
    return;
  const { secret } = after.records.at(-1);
  if (creating) {
    if (
      result.container?.logicalId !== identity.logicalIds.secret ||
      result.container.secretId !== identity.secretId ||
      result.container.createTime !== secret.createTime ||
      !(await start.unused()) ||
      (await source.stillCurrent(start.identity)) !== true
    )
      return;
  } else if (
    result.policyEtag !== secret.policyEtag ||
    !isDeepStrictEqual(proof, await evidence(scope, after, phase))
  )
    return;
  return after;
}

async function provision(scope, start) {
  const stage = await apply(scope, scope.stage, "empty", start);
  if (!stage) return;
  const { owned: _owned, ...installation } = scope.source;
  const proof = await installPreviewRecordVersion({
    stage,
    deployments: declarations(scope, "empty"),
    stateAccessToken: scope.stateAccessToken,
    installation,
  });
  if (proof.state !== "binding-confirmed") return;
  const prepared = await apply(scope, stage, "services", start, proof);
  if (prepared) return { ...proof, state: "record-prepared", stage: prepared };
}

async function admit(scope, start) {
  const proof = await evidence(scope, scope.stage, "services");
  if (proof?.state !== "binding-confirmed") return;
  const stage = await apply(scope, scope.stage, "frontend", start, proof);
  if (stage) return { ...proof, state: "record-admitted", stage };
}

async function run(input, initial) {
  try {
    const scope = snapshot(input, initial);
    if (!scope) return blocked();
    const { source } = scope;
    const record = await updatedRuntimeRecord(source.bindings, source.deploymentOrigin);
    if (!record) return blocked();
    try {
      const start = unstartedDeploymentBinding(source, record);
      return (await (initial ? provision : admit)(scope, start)) ?? blocked();
    } finally {
      record.fill(0);
    }
  } catch {
    return blocked();
  }
}

export const provisionPreviewRecord = (input) => run(input, true);
export const admitPreviewRecord = (input) => run(input, false);
