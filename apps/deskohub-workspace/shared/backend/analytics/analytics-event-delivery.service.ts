import "server-only";

import { postHogRuntimeConfig } from "@/shared/backend/config/posthog.config";

export { flushServerAnalytics } from "@deskohub/workspace-backend/shared/backend/analytics/analytics-event-delivery.service";

/** Whether this deployment sends server events at all. */
export const isServerAnalyticsEnabled = Boolean(
  postHogRuntimeConfig.projectToken
);
