import "server-only";

import { ResendWebhookConfig } from "@deskohub/workspace-backend/shared/backend/email/resend-webhook.config";
import { Layer } from "effect";
import { env } from "@/env";

export { ResendWebhookConfig };

export const workspaceResendWebhookConfigLayer = Layer.sync(
  ResendWebhookConfig,
  () => ({
    apiKey: env.EMAIL_API_KEY,
    deploymentEnvironment: env.VERCEL_ENV,
    webhookSecret: env.RESEND_WEBHOOK_SECRET,
  })
);
