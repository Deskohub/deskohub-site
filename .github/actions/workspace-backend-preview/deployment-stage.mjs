// The environment stage owns the runtime accounts. The PR's record stage
// refers to those accounts without rewriting their dependency edges. Only
// a verified controller can choose the expected deployments and phases.
import { isDeepStrictEqual } from "node:util";
import {
  previewEnvironmentSecretId,
  previewEnvironmentState,
  previewRecordPlan,
  previewRecordStack,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import {
  heldPreviewAccountIdentities,
  readPreviewAccountIdentities,
} from "./account-inventory.mjs";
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

// Modes stay internal: "idle" leaves both stacks unleased, "record" holds
// the record stack and "environment" holds only the environment stack.
async function inspectStage(input, mode) {
  const held = mode === "record";
  const applying = mode === "environment";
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
  const lease =
    held || applying
      ? await requireSameLease({
          request,
          accessToken,
          state: resources.state,
          stack: applying ? previewEnvironmentState.stack : previewRecordStack,
        })
      : undefined;
  // During an environment apply, every account pass must see the holder
  // captured above, not merely a holder that stays the same within the pass.
  const readAccounts = async () => {
    if (!applying) return readPreviewAccountIdentities(reader);
    const accounts = await heldPreviewAccountIdentities(reader);
    await lease();
    return accounts;
  };
  const generations = await list();
  if (!generations || !(await inventory())) return;
  const accounts = await readAccounts();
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
    !isDeepStrictEqual(accounts, await readAccounts()) ||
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
  inspectStage(input, "idle").catch(() => undefined);
export const heldPreviewRecordStage = (input) =>
  inspectStage(input, "record").catch(() => undefined);

/**
 * The record stage as `readPreviewRecordStage` reads it, for the moment an
 * environment apply must corroborate its Alchemy lease before its next
 * write. One unexpired holder must hold the environment stack from before
 * the first read until after the last, renewing it at most, while the
 * record stack stays idle and settled. Takes the same input and returns the
 * same result. This is continuity evidence only: it never establishes that
 * the holder is the executing run, which only the store can check just
 * before it writes. Returns `undefined` on any doubt. Never throws or writes.
 * @param {Parameters<typeof readPreviewRecordStage>[0]} input
 * @returns {ReturnType<typeof readPreviewRecordStage>}
 */
export const readRecordsDuringEnvironmentApply = (input) =>
  inspectStage(input, "environment").catch(() => undefined);
