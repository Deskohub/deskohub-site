// The environment stage owns the runtime accounts. The PR's record stage
// refers to those accounts without rewriting their dependency edges. Only
// a verified controller can choose the expected deployments and phases.
import { isDeepStrictEqual } from "node:util";
import {
  previewEnvironmentSecretId,
  previewRecordPlan,
  previewRecordStack,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readPreviewAccountIdentities } from "./account-inventory.mjs";
import {
  heldPreviewDeploymentSecret,
  readPreviewDeploymentSecret,
} from "./environment-secret.mjs";
import { verifyRemainingIdentities } from "./identity-residue.mjs";
import { copyDataFields } from "./inventory-evidence.mjs";
import {
  previewStageGenerations,
  previewStageReader,
  requireSameLease,
} from "./preview-state.mjs";

const fields = ["desired", "deployments", "accessToken", "request"];

async function inspectStage(input, held) {
  const copy = copyDataFields(input, fields);
  const reader = copy && previewStageReader(copy);
  if (!reader) return;
  const { desired, accessToken, request } = reader;
  const plan = previewRecordPlan(
    Number(desired.resources.pr_number),
    copy.deployments
  );
  const { resources, records, logicalIds } = plan;
  if (!isDeepStrictEqual(resources, desired.resources)) return;
  const ids = [
    previewEnvironmentSecretId(desired.environment_id, "database"),
    ...records.map((record) => record.identity.secretId),
  ];
  const inventory = () =>
    verifyRemainingIdentities(
      reader,
      Object.values(resources.service_accounts),
      ids
    );
  const list = () =>
    previewStageGenerations(reader, previewRecordStack, logicalIds, held);
  const lease = held
    ? await requireSameLease({
        request,
        accessToken,
        state: resources.state,
        stack: previewRecordStack,
      })
    : undefined;
  const generations = await list();
  if (!generations || !(await inventory())) return;
  const accounts = await readPreviewAccountIdentities(reader);
  if (!accounts) return;

  const read = held ? heldPreviewDeploymentSecret : readPreviewDeploymentSecret;
  const observed = [];
  for (const { deploymentId, phase, identity } of records) {
    const secret = await read({
      desired,
      deploymentId,
      phase,
      accessToken,
      request,
    });
    if (
      !secret ||
      secret.generation !== generations[identity.logicalIds.secret]
    )
      return;
    if (
      Object.entries(secret.grants).some(
        ([id, generation]) => generations[id] !== generation
      )
    )
      return;
    observed.push(Object.freeze({ deploymentId, phase, secret }));
  }
  // IAM and secret metadata can change without rewriting an Alchemy row.
  // Read back in reverse so the outgoing record brackets the incoming one.
  for (const { deploymentId, phase, secret } of observed.toReversed()) {
    const current = await read({
      desired,
      deploymentId,
      phase,
      accessToken,
      request,
    });
    if (!isDeepStrictEqual(secret, current)) return;
  }
  // The account rows live in the environment stack. Neither a changed
  // account nor a new provider resource has to touch the record stack.
  if (
    !isDeepStrictEqual(accounts, await readPreviewAccountIdentities(reader)) ||
    !(await inventory())
  )
    return;
  if (!isDeepStrictEqual(generations, await list())) return;
  if (lease) await lease();
  for (const account of Object.values(accounts)) Object.freeze(account);
  return Object.freeze({
    accounts: Object.freeze(accounts),
    generations,
    records: Object.freeze(observed),
  });
}

// Reading the same unexpired holder is necessary during a record apply.
// The store must also establish that the holder is the executing run.
export const readPreviewRecordStage = (input) =>
  inspectStage(input, false).catch(() => undefined);
export const heldPreviewRecordStage = (input) =>
  inspectStage(input, true).catch(() => undefined);
