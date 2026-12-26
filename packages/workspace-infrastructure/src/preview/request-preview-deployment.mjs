// No event payload, earlier inventory or supplied deployment ID can request
// a build. A response here cannot grant access, approve a binding or run E2E.
import { copyClosureDispatch } from "../../../../.github/actions/workspace-backend-preview/closure-controller.mjs";
import {
  proposeDeployment, submitDeployment,
} from "../../../../.github/actions/workspace-backend-preview/deployment-request-controller.mjs";
import { requestedPreview } from "./requested-preview.mjs";

const unverified = () => ({ state: "unknown", reason: "deployment-request-unverified" });

async function processRequest(input, operation) {
  try {
    const dispatch = copyClosureDispatch(input);
    if (!dispatch) return unverified();
    if (dispatch.env?.WORKSPACE_PREVIEW_MODE !== "on-demand") return { state: "refused", reason: "mode-off" };
    const { readPr, deploymentRequestToken, receiptAccessToken } = input;
    const context = { ...dispatch, readPr, deploymentRequestToken, receiptAccessToken };
    if (operation === submitDeployment) {
      context.vercelCreateToken = input.vercelCreateToken;
      context.authorizeDeployment = input.authorizeDeployment;
    }
    const demand = await requestedPreview(context);
    if (demand.state !== "requested") return demand;
    return await operation(context, demand) ?? unverified();
  } catch {
    return unverified();
  }
}

export const prepareFrontendRequest = input => processRequest(input, proposeDeployment);
export const createRequestedFrontend = input => processRequest(input, submitDeployment);
