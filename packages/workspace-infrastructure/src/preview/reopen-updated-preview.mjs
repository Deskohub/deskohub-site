// Fixed adapters. PR data cannot select a writer or supply a probe result.
import * as Redacted from "effect/Redacted";
import {
  restoreUpdatedAccess, verifyUpdatedAccess,
} from "../../../../.github/actions/workspace-backend-preview/reopening-controller.mjs";
import { probeUpdatedPreview } from "./preview-readiness.ts";
import { applyPreviewReopening } from "./preview-reopening.ts";

const apply = ({ request, sandboxAccessToken }, input) =>
  applyPreviewReopening({ ...input, request, accessToken: Redacted.make(sandboxAccessToken) });

export const reopenUpdatedPreview = (input) => restoreUpdatedAccess(input, apply, probeUpdatedPreview);
export const verifyUpdatedPreview = (input) => verifyUpdatedAccess(input, probeUpdatedPreview);
