// Read-only installed-record verification for `inspectRequestedPreview`.
// Keeps trusted reader fields immutable, never permits an installed preview
// to downgrade to standalone absence, and never writes provider state.
import { isDeepStrictEqual, types } from "node:util";
import {
  previewCallbackOriginFingerprint,
  previewEnvironmentSecretId,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { readPreviewAccountIdentities } from "../../../../.github/actions/workspace-backend-preview/account-inventory.mjs";
import { readPreviewApprovalRecord } from "../../../../.github/actions/workspace-backend-preview/approval-record.mjs";
import { verifyBuildAuthority } from "../../../../.github/actions/workspace-backend-preview/build-authority.mjs";
import { copyClosureDispatch } from "../../../../.github/actions/workspace-backend-preview/closure-controller.mjs";
import { createLeaseReader } from "../../../../.github/actions/workspace-backend-preview/coordinator-reader.mjs";
import { isObject, isPlainData } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { observePreviewRecordStage } from "../../../../.github/actions/workspace-backend-preview/preview-state.mjs";
import { currentBuildApproval } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.mjs";
import { separateRecordReader } from "../../../../.github/actions/workspace-backend-preview/publication-readers.mjs";
import { observePublishedPreview } from "../../../../.github/actions/workspace-backend-preview/published-preview.mjs";
import { approvedRollout } from "../../../../.github/actions/workspace-backend-preview/queue-retirement-inventory.mjs";
import { verifyPublishedRecord } from "./verify-published-record.mjs";

const trustedFields = Object.freeze([
  "readPr",
  "request",
  "workflowId",
  "connectCoordinator",
  "neonProjectId",
  "approvalAccessToken",
  "sandboxAccessToken",
  "deploymentRequestToken",
  "receiptAccessToken",
  "approvalWriterToken",
  "journalAccessToken",
  "retirementAccessToken",
]);

const ownField = (input, name) => {
  const field = Object.getOwnPropertyDescriptor(input, name);
  return field?.enumerable && Object.hasOwn(field, "value")
    ? field.value
    : undefined;
};

// Retain key presence even when inherited, non-enumerable or accessor-backed
// so a malformed reader can never fall back to standalone absence.
const optionalReader = (input, name) =>
  name in input ? { [name]: ownField(input, name) } : {};

/**
 * Capture an immutable copy of trusted reader fields before the first await.
 * Caller-supplied overrides (`requested`, `readLease`, `verifyRecord`, etc.)
 * are dropped here and never reach the controller or record verifier.
 */
export function snapshotInspectInput(input) {
  if (types.isProxy(input) || !isObject(input)) return;
  const env = ownField(input, "env");
  const credentials = ownField(input, "credentials");
  const database = ownField(input, "database");
  if (!isPlainData(env) || !isPlainData(credentials) || !isPlainData(database)) return;
  const trusted = {
    env: structuredClone(env),
    credentials: structuredClone(credentials),
    ...Object.fromEntries(
      trustedFields.map((name) => [name, ownField(input, name)])
    ),
    ...optionalReader(input, "changeAccessToken"),
    ...optionalReader(input, "progressAccessToken"),
    ...optionalReader(input, "bindingJournalToken"),
  };
  return {
    trusted,
    database: structuredClone(database),
    sendFrontend: ownField(input, "sendFrontend"),
  };
}

const hasValidRecordReader = (trusted) => {
  if (!isObject(trusted.credentials) || !separateRecordReader(trusted)) {
    return false;
  }
  const {
    bindingJournalToken: token,
    deploymentRequestToken,
    approvalWriterToken,
  } = trusted;
  return token !== deploymentRequestToken && token !== approvalWriterToken;
};

const recordVerified = (record) =>
  record?.state === "record-verified" && record.version === "1";

const preparedBindings = (desired, prepared) => {
  const { approval, rollout, deploymentOrigin, servingDatabase } = prepared;
  return {
    approval,
    rollout: approvedRollout(
      desired,
      { generation: rollout.build_generation },
      approval,
      rollout.image_digest
    ),
    database: {
      secretId: previewEnvironmentSecretId(desired.environment_id, "database"),
      version: servingDatabase.version,
      endpoint: servingDatabase.endpoint,
      neonProjectId: approval.neon_project_id,
      neonBranchId: approval.neon_branch_id,
    },
    callback: {
      originDigest: previewCallbackOriginFingerprint(deploymentOrigin),
    },
  };
};

async function verifyPublishedObservation(trusted, current, prepared, expectInstalled) {
  const dispatch = copyClosureDispatch(trusted);
  if (!dispatch) return;
  const context = { ...dispatch, readPr: trusted.readPr };
  const observe = () =>
    observePublishedPreview(context, current, verifyPublishedRecord);
  const before = await observe();
  if (!before || (expectInstalled ? !recordVerified(before.record) : before.record)) return;
  const { bindings, expected } = before.target;
  if (expected.deploymentOrigin !== prepared.deploymentOrigin ||
      !isDeepStrictEqual(bindings, preparedBindings(current.scope.desired, prepared))) return;
  return {
    recheck: async () => isDeepStrictEqual(before, await observe()),
  };
}

async function pinProbeAuthority(trusted, current, approval) {
  const readLease = createLeaseReader(trusted.connectCoordinator);
  if (!readLease) return;
  const { desired } = current.scope;
  const readLedger = () =>
    readPreviewApprovalRecord({
      request: trusted.request,
      accessToken: trusted.approvalAccessToken,
    });
  const verifyRun = () =>
    verifyBuildAuthority({
      env: trusted.env,
      desired,
      workflowId: trusted.workflowId,
      githubToken: trusted.credentials.GH_TOKEN,
      request: trusted.request,
      readLease,
    });
  const ledger = await readLedger();
  const matchesApproval =
    ledger &&
    isDeepStrictEqual(
      currentBuildApproval(ledger.approvals, desired),
      approval
    );
  const claim = matchesApproval && (await verifyRun());
  if (!claim || !current.stillRequested()) return;
  const stillCurrent = async () =>
    current.stillRequested() &&
    isDeepStrictEqual(await readLedger(), ledger) &&
    isDeepStrictEqual(await verifyRun(), claim) &&
    current.stillRequested();
  return { generation: ledger.generation, stillCurrent };
}

async function verifyFirstHeadRecord(trusted, current, prepared, pinned) {
  const { scope } = current;
  const bindings = preparedBindings(scope.desired, prepared);
  const verify = () =>
    verifyPublishedRecord({
      desired: scope.desired,
      bindings,
      deploymentOrigin: prepared.deploymentOrigin,
      approvalGeneration: pinned.generation,
      sandboxAccessToken: trusted.sandboxAccessToken,
      bindingJournalToken: trusted.bindingJournalToken,
      approvalAccessToken: trusted.approvalAccessToken,
      request: trusted.request,
      stillCurrent: pinned.stillCurrent,
    });
  const before = await verify();
  const sameAccounts = async () =>
    isDeepStrictEqual(
      before.stage.accounts,
      await readPreviewAccountIdentities(scope)
    );
  if (!recordVerified(before) || !(await sameAccounts())) return;
  return {
    recheck: async () =>
      isDeepStrictEqual(before, await verify()) &&
      (await sameAccounts()) &&
      (await pinned.stillCurrent()),
  };
}

async function verifyStandaloneAbsence(scope, pinned) {
  const absent = async () => (await observePreviewRecordStage(scope)) === "absent";
  if (!(await absent()) || !(await pinned.stillCurrent())) return;
  return {
    recheck: async () => (await absent()) && (await pinned.stillCurrent()),
  };
}

/**
 * Prove installed-record publication before a reuse probe, or positive
 * absence of the record stack for standalone simulations. Returns a one-run
 * `recheck()` that proves the same evidence still holds after the frontend GET.
 */
export async function verifyReuseRecord({ trusted, current, prepared }) {
  const expectInstalled = Object.hasOwn(trusted, "bindingJournalToken");
  if (expectInstalled && !hasValidRecordReader(trusted)) return;
  const hasPublicationJournals =
    Object.hasOwn(trusted, "changeAccessToken") ||
    Object.hasOwn(trusted, "progressAccessToken");
  if (hasPublicationJournals) {
    return verifyPublishedObservation(
      trusted,
      current,
      prepared,
      expectInstalled
    );
  }
  const pinned = await pinProbeAuthority(trusted, current, prepared.approval);
  if (!pinned) return;
  return expectInstalled
    ? verifyFirstHeadRecord(trusted, current, prepared, pinned)
    : verifyStandaloneAbsence(current.scope, pinned);
}
