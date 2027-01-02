import { env, vercelHostStage } from "@/env";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";

/** Production payment callbacks belong exclusively to workspace-webhooks. */
export const previewPaymentsEnabled = (provider: "nexi" | "mock") => {
  if (vercelHostStage === "production") return false;
  const request = currentPreviewFrontendRequest();
  if (request) {
    return (
      provider === "mock" && request.isActive() && request.record.mockCheckout
    );
  }
  return env.VERCEL_ENV === "preview" || env.VERCEL_ENV === "development";
};
