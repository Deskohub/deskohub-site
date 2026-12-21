// The protected host selects a review. Neither the dispatch nor a previous
// plan can supply a client, a lease decision or a previously read PR.
import { types } from "node:util";
import { createCoordinatorConnector } from "../../../../.github/actions/workspace-backend-preview/coordinator-connector.mjs";
import { copyDataFields, isObject, isPlainData, refuse } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { createPrReader } from "../../../../.github/actions/workspace-backend-preview/pr-reader.mjs";
import { planPreviewClosure } from "./plan-preview-closure.mjs";
import {
  planPreviewRequest,
  reviewInitialPreviewBuild,
  reviewInitialPreviewProvision,
} from "./plan-preview-request.mjs";
import { reviewEnvKeys } from "../../../../.github/actions/workspace-backend-preview/preview-review-input.mjs";

const unconfigured = () => refuse("controller-unconfigured");
const openReviewHandlers = new Map([
  ["request", planPreviewRequest],
  ["initial-build", reviewInitialPreviewBuild],
  ["initial-provision", reviewInitialPreviewProvision],
]);
export const isOpenPreviewReview = (choice) => openReviewHandlers.has(choice);

/**
 * Run one read-only inspection. The host supplies the exact job fields,
 * node-postgres Client, bounded provider transport and (open PR only) the
 * synchronous process launcher. No workflow or ambient client is selected.
 */
export async function reviewPreviewJob(input, drivers) {
  try {
    if (!isPlainData(input) || !isObject(input) || types.isProxy(drivers)) return unconfigured();
    const { review, coordinator, ...settings } = input;
    const open = isOpenPreviewReview(review);
    if (!open && review !== "closure") return unconfigured();
    const host = copyDataFields(drivers, open ? ["Client", "request", "spawnSync"] : ["Client", "request"]);
    const connection = copyDataFields(coordinator, ["connectionString", "expectedEndpoint"]);
    const env = copyDataFields(settings.env, reviewEnvKeys);
    if (!host || !connection || !env || !reviewEnvKeys.every(key => typeof env[key] === "string")) {
      return unconfigured();
    }
    if (env.WORKSPACE_PREVIEW_MODE !== "on-demand") return refuse("mode-off");
    if (["readPr", "request", "connectCoordinator"].some(key => Object.hasOwn(settings, key))) {
      return unconfigured();
    }
    if (review !== "request" && Object.hasOwn(settings, "bindingJournalToken")) {
      return unconfigured();
    }
    const connectCoordinator = createCoordinatorConnector({ ...connection, Client: host.Client });
    if (!connectCoordinator) return unconfigured();
    const readers = { ...settings, env, request: host.request, connectCoordinator };
    if (!open) return await planPreviewClosure(readers);
    const readPr = createPrReader({ githubToken: settings.credentials?.GH_TOKEN, spawnSync: host.spawnSync });
    if (!readPr) return unconfigured();
    const inspect = openReviewHandlers.get(review);
    return await inspect({ ...readers, readPr });
  } catch {
    return unconfigured();
  }
}
