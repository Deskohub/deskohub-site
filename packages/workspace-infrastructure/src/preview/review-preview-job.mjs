// The protected host selects a review. Neither the dispatch nor a previous
// plan can supply a client, a lease decision or a previously read PR.
import { types } from "node:util";
import { createCoordinatorConnector } from "../../../../.github/actions/workspace-backend-preview/coordinator-connector.mjs";
import { copyDataFields, isObject, isPlainData, refuse } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { createPrReader } from "../../../../.github/actions/workspace-backend-preview/pr-reader.mjs";
import { planPreviewClosure } from "./plan-preview-closure.mjs";
import { planPreviewRequest } from "./plan-preview-request.mjs";
import {
  reviewInitialPreviewBuild,
  reviewInitialPreviewProvision,
} from "./review-initial-deployment.mjs";
import { reviewEnvKeys, validationReviews } from "../../../../.github/actions/workspace-backend-preview/preview-review-input.mjs";

const unconfigured = () => refuse("controller-unconfigured");
const openReviewHandlers = new Map([
  ["request", planPreviewRequest],
  ["initial-build", reviewInitialPreviewBuild],
  ["initial-provision", reviewInitialPreviewProvision],
]);
export const isOpenPreviewReview = (choice) => openReviewHandlers.has(choice);

// The protected host owns every driver. Only the Bun inspection can use the
// dedicated frontend transport. The Node runner never loads the probe graph.
export function previewJobReaders(input, drivers) {
  if (!isPlainData(input) || !isObject(input) || types.isProxy(drivers)) return { refusal: unconfigured() };
  const { review, coordinator, ...settings } = input;
  const validation = validationReviews.includes(review);
  const installed = review === "installed" || review === "status" || validation;
  const connections = validation && review !== "coverage";
  const schema = review === "migration-confirmation" || review === "status" ||
    (review === "coverage" && Object.hasOwn(settings, "migration"));
  const open = installed || isOpenPreviewReview(review);
  if (!open && review !== "closure") return { refusal: unconfigured() };
  const required = ["Client", "request"];
  if (open) required.push("spawnSync");
  if (installed) required.push("sendFrontend");
  if (connections) required.push("direct", "pooled");
  if (schema) required.push("readSchema");
  const host = copyDataFields(drivers, required);
  const connection = copyDataFields(coordinator, ["connectionString", "expectedEndpoint"]);
  const env = copyDataFields(settings.env, reviewEnvKeys);
  if (!host || !connection || !env || !reviewEnvKeys.every(key => typeof env[key] === "string")) {
    return { refusal: unconfigured() };
  }
  if (env.WORKSPACE_PREVIEW_MODE !== "on-demand") return { refusal: refuse("mode-off") };
  const reserved = ["readPr", "request", "connectCoordinator", "sendFrontend", "direct", "pooled", "readSchema"];
  if (reserved.some(key => Object.hasOwn(settings, key))) {
    return { refusal: unconfigured() };
  }
  if (!installed && review !== "request" && Object.hasOwn(settings, "bindingJournalToken")) {
    return { refusal: unconfigured() };
  }
  const connectCoordinator = createCoordinatorConnector({ ...connection, Client: host.Client });
  if (!connectCoordinator) return { refusal: unconfigured() };
  const readers = { ...settings, env, request: host.request, connectCoordinator };
  if (!open) return { review, readers };
  // Only a trusted driver can supply a writer connection pair or inspect the
  // schema. Coverage and status reviews never receive the connection pair.
  if (connections) Object.assign(readers, { direct: host.direct, pooled: host.pooled });
  if (schema) {
    const evidence = copyDataFields(settings.migration, ["plan", "accessToken"]);
    if (!evidence) return { refusal: unconfigured() };
    readers.migration = { ...evidence, readSchema: host.readSchema };
  }
  const readPr = createPrReader({ githubToken: settings.credentials?.GH_TOKEN, spawnSync: host.spawnSync });
  if (!readPr) return { refusal: unconfigured() };
  return {
    review,
    readers: { ...readers, readPr, ...(installed && { sendFrontend: host.sendFrontend }) },
  };
}

/**
 * Run one read-only inspection. The host supplies the exact job fields,
 * node-postgres Client, bounded provider transport and (open PR only) the
 * synchronous process launcher. No workflow or ambient client is selected.
 */
export async function reviewPreviewJob(input, drivers) {
  try {
    const { refusal, review, readers } = previewJobReaders(input, drivers);
    if (refusal) return refusal;
    if (review === "closure") return await planPreviewClosure(readers);
    const inspect = openReviewHandlers.get(review);
    return inspect ? await inspect(readers) : unconfigured();
  } catch {
    return unconfigured();
  }
}
