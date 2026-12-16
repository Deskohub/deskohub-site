// Initializing the first idle slot is separate from all claim and recovery
// paths. A missing live object alone cannot establish that the slot is new.
import { isDeepStrictEqual } from "node:util";
import { buildRecordScope, readBuildRecord } from "./build-record.mjs";
import { initialBuildBytes } from "./build-record-write.mjs";
import { createInitialRecord, unusedRecordKey } from "./record-storage-write.mjs";
import { inspectBeforeFirstBuild } from "./initial-repository.mjs";
import { refuse } from "./inventory-evidence.mjs";
import { inspectPreviewSandbox } from "./sandbox-setup.mjs";

export async function createInitialBuildRecord(input) {
  const { context: { claim }, sandbox, workflowId } = input;
  const { desired, accessToken, request } = sandbox;
  const scope = buildRecordScope(desired);
  const bytes = scope && initialBuildBytes(claim, scope, workflowId);
  if (!bytes) return refuse("build-unverified");
  const target = { accessToken, request, key: scope.key };
  const observe = async () => {
    const setup = await inspectPreviewSandbox({ accessToken, request });
    return setup.state === "verified" ? inspectBeforeFirstBuild(input) : refuse("sandbox-unverified");
  };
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
