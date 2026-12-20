// Initializing the first idle slot is separate from all claim and recovery
// paths. A missing live object alone cannot establish that the slot is new.
import { isDeepStrictEqual } from "node:util";
import { buildRecordScope, readBuildRecord } from "./build-record.mjs";
import { initialBuildBytes } from "./build-record-write.mjs";
import { hasOnlyGeneration, readHistories } from "./record-storage-history.mjs";
import { createInitialRecord, unusedRecordKey } from "./record-storage-write.mjs";
import { inspectBeforeFirstBuild } from "./initial-repository.mjs";
import { refuse } from "./inventory-evidence.mjs";
import { inspectPreviewSandbox } from "./sandbox-setup.mjs";

const initialBuildTarget = ({ context: { claim }, sandbox: { desired, accessToken, request }, workflowId }) => {
  const scope = buildRecordScope(desired);
  const bytes = scope && initialBuildBytes(claim, scope, workflowId);
  return bytes && { bytes, target: { accessToken, request, key: scope.key } };
};

const verifiedSandbox = async ({ accessToken, request }) =>
  (await inspectPreviewSandbox({ accessToken, request })).state === "verified";

const observeBeforeBuildRecord = async (input) =>
  await verifiedSandbox(input.sandbox) ? inspectBeforeFirstBuild(input) : refuse("sandbox-unverified");

// Release writes the same idle bytes as initialization. Only the original
// generation can justify a first build, even if the image has disappeared.
export async function isInitialIdleBuild({ sandbox, workflowId }, idle) {
  const { desired, request, accessToken } = sandbox;
  const scope = buildRecordScope(desired);
  if (!scope || idle?.claim !== null) return false;
  try {
    const history = await readHistories(request, accessToken, scope.key);
    return hasOnlyGeneration(history, idle.generation) &&
      isDeepStrictEqual(idle, await readBuildRecord({ ...sandbox, workflowId }));
  } catch {
    return false;
  }
}

export async function inspectInitialBuildRecord(input) {
  const prepared = initialBuildTarget(input);
  if (!prepared) return refuse("build-unverified");
  if (!await unusedRecordKey(prepared.target)) return refuse("build-history-unverified");
  const result = await observeBeforeBuildRecord(input);
  if (result.state !== "empty") return result;
  if (!await verifiedSandbox(input.sandbox)) return refuse("sandbox-unverified");
  if (!await unusedRecordKey(prepared.target)) return refuse("build-history-unverified");
  return await input.context.stillCurrent() ? result : refuse("checkpoint-stale");
}

export async function createInitialBuildRecord(input) {
  const { sandbox, workflowId } = input;
  const prepared = initialBuildTarget(input);
  if (!prepared) return refuse("build-unverified");
  const { bytes, target } = prepared;
  const observe = () => observeBeforeBuildRecord(input);
  if (!await unusedRecordKey(target)) return refuse("build-history-unverified");
  const before = await observe();
  if (before.state !== "empty") return before;
  const unchanged = async () => isDeepStrictEqual(before, await observe());
  const written = await createInitialRecord({ ...target, bytes: new TextEncoder().encode(bytes), authorize: unchanged });
  if (written.state !== "created") return written;

  const settled = async () => isDeepStrictEqual(
    { generation: written.generation, claim: null }, await readBuildRecord({ ...sandbox, workflowId })
  );
  if (!await settled() || !await unchanged() || !await settled()) {
    return refuse("initial-build-unconfirmed");
  }
  return { state: "initialized" };
}
