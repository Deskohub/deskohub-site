// A protected observation, never serialized or accepted from a caller.
// Capture the trusted readers once. The request, published rows, current
// approval and runtime must all survive the protected frontend probe.
import { isDeepStrictEqual } from "node:util";
import { copyClosureDispatch } from "../../../../.github/actions/workspace-backend-preview/closure-controller.mjs";
import { bindingReaders } from "../../../../.github/actions/workspace-backend-preview/publication-readers.mjs";
import { observePublishedPreview } from "../../../../.github/actions/workspace-backend-preview/published-preview.mjs";
import { verifyPublishedRecord } from "./verify-published-record.mjs";
import { requestedPreview } from "./requested-preview.mjs";
import { probeUpdatedPreview } from "./preview-readiness.ts";

export async function readProbedPreview(input, matches = () => true) {
  const { readPr, sendFrontend } = input;
  const dispatch = copyClosureDispatch(input);
  if (!dispatch) return;
  const context = { ...dispatch, ...bindingReaders(input), readPr };
  const demand = await requestedPreview(context);
  if (demand.state === "skipped") return demand;
  if (demand.state !== "requested" || typeof sendFrontend !== "function" || !matches) return;
  const inspect = () => observePublishedPreview(context, demand, verifyPublishedRecord);
  const publication = await inspect();
  if (!publication) return;
  const { bindings, expected } = publication.target;
  if (!matches(expected.writerEndpoint)) return;
  const generation = await probeUpdatedPreview(bindings, expected.deploymentOrigin, sendFrontend);
  const stillPublished = async () => isDeepStrictEqual(publication, await inspect()) &&
    matches(expected.writerEndpoint);
  if (!generation || !await stillPublished()) return;
  return { state: "probed", generation, publication, demand, context, stillPublished };
}
