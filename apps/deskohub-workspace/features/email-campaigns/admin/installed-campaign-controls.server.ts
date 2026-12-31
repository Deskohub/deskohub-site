import "server-only";

import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";

/**
 * Whether campaign delivery and automation-execution controls should be shown
 * on the current request. Verified installed previews (including closed or
 * invalidated continuations) hide controls that send or test-send a one-off
 * campaign, retry delivery, start a dry run, or change automation execution
 * state; ordinary hosts retain all controls. Presentation only; grants no
 * authority.
 */
export const areCampaignExecutionControlsAvailable = (): boolean =>
  currentPreviewFrontendRequest() === undefined;
