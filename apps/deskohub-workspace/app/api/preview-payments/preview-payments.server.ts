import { env, vercelHostStage } from "@/env";

/** Production payment callbacks belong exclusively to workspace-webhooks. */
export const previewPaymentsEnabled = () =>
  vercelHostStage !== "production" &&
  (env.VERCEL_ENV === "preview" || env.VERCEL_ENV === "development");
