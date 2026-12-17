// One chain per handoff. A step is usable only with the whole prefix
// and no later progress, even in noncurrent or soft-deleted history.
import { isDeepStrictEqual } from "node:util";
import { evidenceDigest } from "./inventory-evidence.mjs";
import {
  readRolloutProgress, rolloutProgressSchema, rolloutProgressSteps,
  unusedRolloutProgress, writeRolloutProgress,
} from "./rollout-progress-journal.mjs";

const inspect = async (storage, step) => {
  const reader = { ...storage, step };
  if (await unusedRolloutProgress(reader)) return null;
  return readRolloutProgress(reader);
};

// A later main revision may inspect progress. Bind the original writer
// and observation to the exact state that writer actually confirmed.
const observedResult = ({ after_digest, ...record }, digest) =>
  evidenceDigest({ record, digest });

export function matchesResult(progress, digest) {
  const entry = progress?.completed.at(-1)?.entry;
  return !!entry && !!digest && entry.after_digest === observedResult(entry, digest);
}

function progressEntry({ change, claim, build, image, identity }, previous, step, after, stored) {
  const entry = {
    schema: rolloutProgressSchema,
    repository_id: change.entry.repository_id,
    pr_number: change.entry.pr_number,
    environment_id: change.entry.environment_id,
    head_sha: change.entry.head_sha,
    step,
    change_generation: change.generation,
    previous_generation: previous.generation,
    build_generation: build.generation,
    change_digest: evidenceDigest(change.entry),
    before_digest: previous.digest,
    after_digest: stored?.after_digest,
    image_digest: image,
    workflow_id: change.entry.workflow_id,
    run_id: stored?.run_id ?? claim.run_id,
    run_attempt: "1",
    controller_sha: stored?.controller_sha ?? claim.workflow_sha,
    observed_at: stored?.observed_at ?? new Date().toISOString(),
  };
  if (step === "publishing") {
    entry.identity_digest = stored?.identity_digest ?? identity;
    entry.stage_digest = stored?.stage_digest ?? after;
    entry.after_digest = observedResult(entry, entry.stage_digest);
  } else if (!stored) entry.after_digest = observedResult(entry, after);
  return entry;
}

export async function readProgress(storage, change) {
  const records = await Promise.all(rolloutProgressSteps.map((step) => inspect(storage, step)));
  const completed = [];
  let previous = {
    digest: change.entry.previous_digest,
    generation: change.generation,
    createdAt: change.createdAt,
  };
  if (Date.parse(previous.createdAt) > Date.now()) return;
  const first = records[0]?.entry;
  const image = first?.image_digest;
  const build = { generation: first?.build_generation, claim: null };
  if (first && build.generation === change.entry.build_generation) return;
  for (const [index, record] of records.entries()) {
    if (record === null) continue;
    if (!record || index !== completed.length) return;
    const { entry, generation, createdAt } = record;
    if (Date.parse(entry.observed_at) < Date.parse(previous.createdAt) || Date.parse(createdAt) > Date.now()) return;
    const expected = progressEntry({ change, build, image }, previous, rolloutProgressSteps[index], undefined, entry);
    if (!isDeepStrictEqual(entry, expected)) return;
    previous = { digest: evidenceDigest(record), generation, createdAt };
    completed.push(record);
  }
  return { completed, previous, next: rolloutProgressSteps[completed.length] };
}

// The entry's writer, controller and observation time are verified on
// readback too. An ambiguous write cannot be repeated by a later attempt.
export async function finishProgress(source, progress, result, after, authorize) {
  const { previous, next:step } = progress;
  const entry = progressEntry(result, previous, step, after);
  const same = async () => isDeepStrictEqual(progress, await readProgress(source, result.change));
  if (Date.parse(entry.observed_at) < Date.parse(previous.createdAt)) return;
  const written = await writeRolloutProgress({
    ...source, step, entry, authorize: async () => await same() && await authorize() === true,
  });
  if (written.state !== "created") return;
  const verified = await readProgress(source, result.change);
  const final = verified?.completed.at(-1);
  if (final?.generation === written.generation && isDeepStrictEqual(entry, final.entry) &&
      isDeepStrictEqual(progress.completed, verified.completed.slice(0,-1))) return verified;
}
