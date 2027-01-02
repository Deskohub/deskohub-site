import "server-only";

import {
  type AutomationDetail,
  AutomationPreviewId,
} from "@deskohub/workspace-admin-api";
import { Effect, Option, Schema } from "effect";
import {
  getSearchParam,
  type SearchParamsRecord,
} from "@/shared/utils/search-params";
import type { AutomationDryRunWithLifecycle } from "../../../automation/backend/automation-dry-run.service";
import {
  isInstalledOperationNotFound,
  runCampaignPage,
} from "../../installed-campaigns.server";

const decodePreviewId = Schema.decodeUnknownOption(AutomationPreviewId);

/**
 * The dry run the preview tab shows: the job `activation` names, else the
 * one the `preview` search parameter names, which keeps a failed or
 * superseded job and the last results visible once activation no longer
 * points at them. Another campaign's or an expired job shows nothing.
 */
export const loadAutomationDryRun = async (
  automation: AutomationDetail,
  searchParams: SearchParamsRecord
): Promise<AutomationDryRunWithLifecycle | undefined> => {
  const previewId =
    automation.activation._tag === "PreviewRunning" ||
    automation.activation._tag === "Ready"
      ? Option.some(automation.activation.previewId)
      : decodePreviewId(getSearchParam(searchParams, "preview"));
  if (Option.isNone(previewId)) return undefined;
  const cursor = getSearchParam(searchParams, "cursor");
  const dryRun = await runCampaignPage(
    "email-campaigns.admin.load-automation-dry-run",
    (invoke) =>
      invoke("getAutomationDryRun", {
        previewId: previewId.value,
        ...(cursor && { cursor }),
      }).pipe(
        Effect.map(Option.some),
        Effect.catchIf(isInstalledOperationNotFound, () => Effect.succeedNone)
      )
  );
  return Option.getOrUndefined(
    Option.filter(
      dryRun,
      (candidate) => candidate.campaignId === automation.campaignId
    )
  );
};
