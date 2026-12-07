export {
  deploymentResendRequestTimeouts,
  makeResendEmailAttempt,
  makeResendEmailProvider,
  type ResendEmailProviderConfig,
  type ResendRequestTimeouts,
  resendIdempotencyMismatchCode,
  resendRequestTimeouts,
} from "./backend/resend-provider";
export {
  type ResendWebhookVerification,
  verifyResendWebhook,
} from "./backend/resend-webhook";
