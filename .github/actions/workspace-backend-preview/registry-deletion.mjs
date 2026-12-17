// Deletes one PR's drained preview image repository, the first rollout only.
//
// `deleteDrainedPreviewRegistry` sends at most one request that changes
// anything: a bodyless DELETE of the PR's canonical Artifact Registry v1
// repository, rebuilt from the canonical desired environment. It never
// deletes a package, image, tag or project, and never calls another region
// or API. The installed provider schema
// (`deleteProjectsLocationsRepositories`) takes the name alone: the service
// offers no etag or other precondition, so the delete is conditional only
// on the observations made just before it.
//
// The caller owns the exact approval, the original Alchemy registry stage
// generation and its held lease, the absence of any active build, the empty
// services stage, independent proof that nobody outside this reader refers
// to the repository, and the final confirmation. This primitive reads no
// stage. It requires, twice, once on each side of a single `authorize()`:
//
// 1. the repository is live, carries the registered policy and was created
//    at `created`, so a recreated repository of the same name is refused;
// 2. it holds exactly one image, tagged with the PR's exact head tag at
//    `imageDigest`, and the tags listing agrees;
// 3. no Cloud Run service or revision in the sandbox region refers to the
//    repository in any way;
// 4. the images and then the repository read back unchanged.
//
// The delete must answer 200 with a long-running operation of the sandbox
// project and region, which must complete with `google.protobuf.Empty`. Up
// to 10 bounded GETs poll that exact operation. Afterwards Google must
// answer NOT_FOUND for the repository and Cloud Run must still hold no
// reference. Anything else, including a lost reply, is `false` without a
// retry. The answer is a boolean only: no provider text leaves this module.
import { setTimeout as sleep } from "node:timers/promises";
import {
  previewSandboxProject,
  previewSandboxProjectNumber,
  previewSandboxRegion,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { observeRepositoryImages } from "./image-tags.mjs";
import { accessTokenPattern, copyDataFields, digestPattern, hasExactKeys, isObject, isUtcTimestamp } from "./inventory-evidence.mjs";
import { readProviderJson } from "./provider-read.mjs";
import { artifactRegistry, observePreviewImageRepository, previewImageScope } from "./registry-policy.mjs";
import { observeRunImageReferences } from "./run-image-references.mjs";

const maxOperationPolls = 10;
const pollIntervalMs = 3_000;
const maxOperationBytes = 64 * 1024;

const operationNamePattern = new RegExp(
  `^projects/(?:${previewSandboxProject}|${previewSandboxProjectNumber})/locations/${previewSandboxRegion}/operations/[A-Za-z0-9_-]{1,128}$`
);
const operationKeys = new Set(["name", "metadata", "done", "response", "error"]);
const emptyType = "type.googleapis.com/google.protobuf.Empty";
const metadataType = "type.googleapis.com/google.devtools.artifactregistry.v1.OperationMetadata";

const requiredKeys = ["desired", "created", "imageDigest", "accessToken", "request", "authorize"];

/**
 * The input's own data values, or undefined. Accessors, inherited, symbol
 * and unknown keys are refused, so no read can run caller code.
 */
const readInput = (input) => {
  const keys = isObject(input) && Object.hasOwn(input, "wait") ? [...requiredKeys, "wait"] : requiredKeys;
  const values = copyDataFields(input, keys);
  if (!values) return;
  const { desired, created, imageDigest, accessToken, request, authorize, wait } = values;
  const scope = previewImageScope(desired);
  if (
    !scope ||
    !isUtcTimestamp(created, { fractionalSeconds: true }) ||
    typeof imageDigest !== "string" ||
    !digestPattern.test(imageDigest) ||
    typeof accessToken !== "string" ||
    !accessTokenPattern.test(accessToken) ||
    typeof request !== "function" ||
    typeof authorize !== "function" ||
    (Object.hasOwn(values, "wait") && typeof wait !== "function")
  ) {
    return undefined;
  }
  return {
    scope,
    created,
    imageDigest,
    accessToken,
    request,
    authorize,
    wait: wait ?? ((ms) => sleep(ms)),
  };
};

/** The caller's transport with every method but GET refused. */
const readOnly = (request) => (url, init) =>
  init?.method === "GET" ? request(url, init) : Promise.reject(new Error("refused"));

const isOnlyHeadImage = (images, scope, imageDigest) => {
  if (images.state !== "present" || !isObject(images.value) || !hasExactKeys(images.value, ["tags"])) return false;
  const { tags } = images.value;
  return (
    Array.isArray(tags) &&
    tags.length === 1 &&
    isObject(tags[0]) &&
    hasExactKeys(tags[0], ["tag", "digest"]) &&
    tags[0].tag === scope.tag &&
    tags[0].digest === imageDigest
  );
};

const isRepositoryAt = (repository, created) =>
  repository.state === "present" && repository.value?.created === created;

/**
 * Whether the repository is still the one created at `created`, holds only
 * the PR's head image and has no Cloud Run reference, with the images and
 * the repository unchanged after the scan.
 */
const isDrained = async ({ scope, created, imageDigest, accessToken, request }) => {
  const read = { desired: scope.desired, accessToken, request };
  if (!isRepositoryAt(await observePreviewImageRepository(read), created)) return false;
  if (!isOnlyHeadImage(await observeRepositoryImages(read), scope, imageDigest)) return false;
  const tags = [{ tag: scope.tag, digest: imageDigest }];
  if ((await observeRunImageReferences({ ...read, tags })) !== "absent") return false;
  if (!isOnlyHeadImage(await observeRepositoryImages(read), scope, imageDigest)) return false;
  return isRepositoryAt(await observePreviewImageRepository(read), created);
};

/**
 * One operation answer: `{ done: true }` on success, `{ done: false, name }`
 * while it runs, or undefined for anything else, including an operation
 * error, another project, region or API, or a name that changed.
 */
const settle = (operation, expected) => {
  if (!isObject(operation) || Object.keys(operation).some((key) => !operationKeys.has(key))) return undefined;
  const { name, metadata, done, response, error } = operation;
  if (typeof name !== "string" || !operationNamePattern.test(name)) return undefined;
  if (expected !== undefined && name !== expected) return undefined;
  if (error !== undefined) return undefined;
  if (metadata !== undefined && !(isObject(metadata) && hasExactKeys(metadata, ["@type"]) && metadata["@type"] === metadataType)) {
    return undefined;
  }
  if (done === true) {
    return isObject(response) && hasExactKeys(response, ["@type"]) && response["@type"] === emptyType
      ? { done: true }
      : undefined;
  }
  if (done !== undefined && done !== false) return undefined;
  return response === undefined ? { done: false, name } : undefined;
};

const operationRead = { reason: "registry-delete", maxBytes: maxOperationBytes };

/** Sends the single DELETE and follows its operation to a verified success. */
const deleteRepository = async ({ scope, accessToken, request, wait }) => {
  const url = `${artifactRegistry}/${scope.registry.name}`;
  const reply = await readProviderJson(request, accessToken, url, { ...operationRead, method: "DELETE" });
  if (reply.status !== 200) return false;
  let state = settle(reply.body, undefined);
  for (let poll = 0; state?.done === false && poll < maxOperationPolls; poll++) {
    await wait(pollIntervalMs);
    const answer = await readProviderJson(readOnly(request), accessToken, `${artifactRegistry}/${state.name}`, operationRead);
    state = answer.status === 200 ? settle(answer.body, state.name) : undefined;
  }
  return state?.done === true;
};

/** Google's NOT_FOUND for the repository and still no Cloud Run reference. */
const isDeleted = async ({ scope, imageDigest, accessToken, request }) => {
  const read = { desired: scope.desired, accessToken, request };
  if ((await observePreviewImageRepository(read)).state !== "absent") return false;
  const tags = [{ tag: scope.tag, digest: imageDigest }];
  return (await observeRunImageReferences({ ...read, tags })) === "absent";
};

/**
 * Deletes the PR's drained preview image repository. Resolves to `true` only
 * after a verified deletion; never throws.
 * @param {{
 *   desired: unknown,
 *   created: unknown,
 *   imageDigest: unknown,
 *   accessToken: unknown,
 *   request: unknown,
 *   authorize: unknown,
 *   wait?: unknown,
 * }} input `created` is `observePreviewImageRepository`'s `value.created`;
 *   `imageDigest` is the head image's canonical `sha256:<hex>` digest;
 *   `request` has no default; `authorize` is asked once and must resolve to
 *   literal `true`; `wait(ms)` paces operation polls.
 * @returns {Promise<boolean>}
 */
export const deleteDrainedPreviewRegistry = async (input) => {
  try {
    const values = readInput(input);
    if (!values) return false;
    const reads = { ...values, request: readOnly(values.request) };
    if (!(await isDrained(reads))) return false;
    let allowed;
    try {
      allowed = await values.authorize.call(undefined);
    } catch {
      return false;
    }
    if (allowed !== true) return false;
    if (!(await isDrained(reads))) return false;
    if (!(await deleteRepository(values))) return false;
    return await isDeleted(reads);
  } catch {
    return false;
  }
};
