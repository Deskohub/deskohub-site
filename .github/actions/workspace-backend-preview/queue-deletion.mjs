// Deletes one drained Cloud Tasks queue of a Workspace preview environment.
//
// `deleteDrainedPreviewQueue` removes only the canonical sandbox queue that
// `desired` derives for one known topic. The caller owns the stage: it holds
// the lease and checks state, siblings and receipts through `authorize`, so
// this module reads no state object or lease. In order it:
// 1. proves the queue live at its exact name, running, without a queue-level
//    target and with its retry contract, its policy explicitly empty with
//    exactly the given canonical etag, and no task in one basic page;
// 2. requires `authorize()` to resolve to the literal `true`;
// 3. repeats the queue, policy and task checks immediately before DELETE;
// 4. sends exactly one DELETE for that queue, and requires 200 with `{}`;
// 5. requires a fresh read of the queue to be Google's exact NOT_FOUND.
// Cloud Tasks offers no etag or emptiness precondition on DeleteQueue, so a
// task enqueued between step 3 and step 4 is deleted with the queue. Callers
// must have removed every enqueue grant and stopped publishers first.
//
// It never retries, logs, changes IAM, creates, purges or pauses a queue, or
// reads a task beyond its name. Any doubt reads as `false`. A `false` after
// authorization is unknown: the queue may or may not be gone, and nothing
// here recovers it.
import { isIamPolicyEtag } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";
import { accessTokenPattern, copyDataFields, isEmptyRecord } from "./inventory-evidence.mjs";
import { canonicalPreviewStage } from "./preview-state.mjs";
import { readProviderJson, readResource } from "./provider-read.mjs";
import { tasksApi, verifyDrainedQueue } from "./queue-inventory.mjs";

const optionKeys = Object.freeze(["desired", "topic", "policyEtag", "accessToken", "request", "authorize"]);
const deleteAnswerBytes = 1024;

/** Validates every input and rebuilds the queue name before any request. */
const plan = (options) => {
  const copy = copyDataFields(options, optionKeys);
  if (!copy) return undefined;
  const { desired, topic, policyEtag, accessToken, request, authorize } = copy;
  if (
    typeof topic !== "string" ||
    !isIamPolicyEtag(policyEtag) ||
    typeof accessToken !== "string" ||
    !accessTokenPattern.test(accessToken) ||
    typeof request !== "function" ||
    typeof authorize !== "function"
  ) {
    return undefined;
  }
  // Only the rebuilt copy is used from here; `desired` itself is never read again.
  const canonical = canonicalPreviewStage(desired);
  if (!canonical || !Object.hasOwn(canonical.resources.queues, topic)) return undefined;
  const { project, region, queues } = canonical.resources;
  return {
    reader: { desired: canonical, request, accessToken },
    topic,
    policyEtag,
    fullName: `projects/${project}/locations/${region}/queues/${queues[topic]}`,
    authorize,
  };
};

/**
 * Deletes the environment's drained queue for `topic`, and resolves `true`
 * only when Google confirmed the deletion and a fresh read finds no queue.
 * Never throws. A `false` before `authorize` resolved `true` means nothing was
 * sent; after that, the outcome is unknown.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   topic: string,
 *   policyEtag: string,
 *   accessToken: string,
 *   request: (url: string, init: RequestInit) => Promise<Response>,
 *   authorize: () => Promise<boolean>,
 * }} options
 * @returns {Promise<boolean>}
 */
export const deleteDrainedPreviewQueue = async (options) => {
  try {
    const planned = plan(options);
    if (!planned) return false;
    const { reader, topic, policyEtag, fullName, authorize } = planned;
    const { request, accessToken } = reader;

    const quiet = () => verifyDrainedQueue(reader, topic, policyEtag);
    if (!await quiet()) return false;
    if ((await authorize()) !== true) return false;
    if (!await quiet()) return false;

    const { status, body } = await readProviderJson(request, accessToken, `${tasksApi}/${fullName}`, {
      method: "DELETE",
      reason: "queue-delete-uncertain",
      maxBytes: deleteAnswerBytes,
    });
    if (status !== 200 || !isEmptyRecord(body)) return false;

    const after = await readResource(request, accessToken, `${tasksApi}/${fullName}`, {
      reason: "queue-delete-unconfirmed",
    });
    return after === undefined;
  } catch {
    return false;
  }
};
