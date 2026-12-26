// Synthetic retirement histories in a stub bucket. Nothing here reaches a
// real bucket, provider or credential.
import {
  previewDeliverySteps, previewQueueTopics,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { accessToken, bucket, desiredFor, digest, encode, json, receiptFor, sha, world } from "./drain-receipt.test-utils.mjs";
import { retirementKey } from "./retirement-journal.mjs";
import { installedRetirementProgress, retirementProgress } from "./retirement-history.mjs";

export const recordSteps = ["record-frontend", "record-services", "record-container"];
export const ordinarySteps = [...previewDeliverySteps.map(({ id }) => id), "image-repository"];
const afterApi = ordinarySteps.indexOf("api-service") + 1;
export const installedSteps = [
  "record-frontend", ...ordinarySteps.slice(0, afterApi), "record-services", "record-container",
  ...ordinarySteps.slice(afterApi),
];
export const phases = ["intent", "completion"];
export const instant = (ms) => new Date(Date.parse("2026-09-10T08:03:00Z") + ms).toISOString();
export const encodeDigest = (n) => n.toString(16).padStart(64, "0");
export const callbackOriginDigest = digest("c");
const entryTime = (index, phase) => instant(10 * index + (phase === "intent" ? 1 : 2));

/**
 * A bucket holding `count` completed steps of `sequence`, then, with
 * `pending`, the next step's intent alone. `read` follows the ordinary path,
 * `readInstalled` the installed one.
 */
export const fixture = (count, { pending = false, number = 42, storage, sequence = ordinarySteps } = {}) => {
  const desired = desiredFor(number);
  const recorded = receiptFor(desired, { observed_at: instant(-2000) });
  const snapshot = {
    closure: { closed_at: "2026-09-10T08:03:00Z" },
    claim: { workflow_id: recorded.workflow_id }, build: { generation: recorded.build_generation },
  };
  const queues = {
    stored: { receipt: recorded, generation: "14", confirmationGeneration: "18" },
    removed: previewQueueTopics.map((topic) => ({ entry: { topic } })),
    previous: { generation: "15", digest: encodeDigest(0), createdAt: instant(0) },
  };
  const hooks = {
    metadata: ({url}, {live}) => {
      if (!live) return;
      const name = decodeURIComponent(url.pathname.split("/").at(-1));
      const { observed_at } = JSON.parse(new TextDecoder().decode(live.bytes));
      return json(200, { name, bucket, generation: live.generation, timeCreated: observed_at });
    },
  };
  const w = storage ?? world({ hooks });
  const keyOf = (stepId, phase) => retirementKey(desired.environment_id, stepId, phase);
  const key = (i, phase) => keyOf(sequence[i], phase);
  const stored = (i, phase) => w.at(key(i, phase));
  const storedStep = (stepId, phase) => w.at(keyOf(stepId, phase));
  const source = { desired, accessToken, request: w.request };
  const read = (expected) => retirementProgress(source, snapshot, queues, expected);
  const readInstalled = (expected) => installedRetirementProgress(source, snapshot, queues, expected);
  let previous = queues.previous;
  const completed = [];
  let intent;
  const save = (index, entry) => {
    const generation = w.write(key(index, entry.phase), encode(entry));
    return { generation, createdAt: entry.observed_at, entry };
  };
  for (let i=0;i<count+Number(pending);i++) {
    intent = save(i,{
      schema:"workspace-preview-retirement/v2",
      repository_id:recorded.repository_id,
      pr_number:recorded.pr_number,
      environment_id:recorded.environment_id,
      head_sha:recorded.head_sha,
      step_id:sequence[i],
      phase:"intent",
      drain_generation:queues.stored.generation,
      previous_generation:previous.generation,
      approval_digest:recorded.approval_digest,
      build_generation:recorded.build_generation,
      writer_endpoint:digest("7"),
      callback_origin_digest:callbackOriginDigest,
      image_digest:"sha256:"+digest("a"),
      before_digest:previous.digest,
      marker_digest:encodeDigest(100+i),
      workflow_id:recorded.workflow_id,
      run_id:String(2000+i),
      run_attempt:"1",
      controller_sha:sha(i%2?"e":"d"),
      closed_at:snapshot.closure.closed_at,
      observed_at:entryTime(i,"intent"),
    });
    if (i===count) break;
    const completion=save(i,{
      ...intent.entry, phase:"completion", observed_at:entryTime(i,"completion"),
      intent_generation:intent.generation, after_digest:encodeDigest(i+1),
    });
    completed.push({intent,completion});
    previous={generation:completion.generation,digest:completion.entry.after_digest,createdAt:completion.createdAt};
  }
  return {
    w, desired, read, readInstalled, stored, storedStep, keyOf, queues, snapshot, previous, completed, intent, hooks,
  };
};
