import {
  type CampaignOperationName,
  OperationUnavailable,
} from "@deskohub/workspace-admin-api";

/** Installed previews have no campaign delivery queue or automation worker. */
const installedCampaignOperationPolicy = {
  listCampaignAudiences: "allowed",
  getCampaignAudience: "allowed",
  createCampaignAudience: "allowed",
  updateCampaignAudience: "allowed",
  archiveCampaignAudience: "allowed",
  unarchiveCampaignAudience: "allowed",
  deleteCampaignAudience: "allowed",
  countCampaignAudienceRecipients: "allowed",
  listCampaignTemplates: "allowed",
  previewCampaignTemplate: "allowed",
  listCampaigns: "allowed",
  getCampaign: "allowed",
  getCampaignEditorContent: "allowed",
  createCampaign: "allowed",
  updateCampaign: "allowed",
  duplicateCampaign: "allowed",
  deleteCampaign: "allowed",
  previewCampaignRecipients: "allowed",
  getCampaignSettings: "allowed",
  getCampaignSendStatus: "allowed",
  testSendCampaign: "refused",
  sendCampaign: "refused",
  retryCampaign: "refused",
  getAutomation: "allowed",
  updateAutomationFlow: "allowed",
  dryRunAutomation: "refused",
  getAutomationDryRun: "allowed",
  activateAutomation: "refused",
  pauseAutomation: "refused",
  resumeAutomation: "refused",
  archiveAutomation: "refused",
  listAutomationVersions: "allowed",
  getAutomationVersion: "allowed",
  getAutomationRunStats: "allowed",
  listAutomationRuns: "allowed",
  getAutomationRun: "allowed",
  previewCalendarExpression: "allowed",
  getAutomationEngineHealth: "allowed",
} as const satisfies Record<CampaignOperationName, "allowed" | "refused">;

export const isInstalledCampaignOperationAllowed = (
  operation: CampaignOperationName
): boolean => installedCampaignOperationPolicy[operation] === "allowed";

export const installedCampaignOperationRefused = (
  operation: CampaignOperationName
) =>
  new OperationUnavailable({
    code: "preview-operation-unavailable",
    message: `Campaign operation "${operation}" is unavailable on an installed preview.`,
  });
