import "server-only";

import {
  checkoutPaymentProviderMode as configuredMode,
  paymentProviderSettings as configuredPayments,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-provider-selection";
import { Config, Effect } from "effect";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { failPreviewBackend } from "@/shared/rpc/workspace-backend-preview.server";

export { selectCheckoutPaymentProvider } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-provider-selection";

/** Read once under the deployment's own configuration. Only the decision is retained. */
export const installedMockCheckout = Effect.gen(function* () {
  const host = yield* Config.String("VERCEL_ENV");
  const stage = yield* Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
    Config.withDefault("")
  );
  if (host !== "preview" || (stage && stage !== "preview")) return false;
  const settings = yield* configuredPayments;
  if (!settings.mockEnabled || settings.mode !== "mock") return false;
  const { vercelHostStage } = yield* Effect.promise(() => import("@/env"));
  return vercelHostStage !== "production";
}).pipe(Effect.catchCause(() => Effect.succeed(false)));

export const paymentProviderSettings = Effect.suspend(() => {
  const request = currentPreviewFrontendRequest();
  if (!request) return configuredPayments;
  const enabled = request.isActive() && request.record.mockCheckout;
  // A disabled installation still cannot offer a bank account or a live provider.
  return Effect.succeed({
    mode: "mock",
    mockEnabled: enabled,
    mockPreview: enabled,
  } as const);
});

export const checkoutPaymentProviderMode = Effect.gen(function* () {
  const request = currentPreviewFrontendRequest();
  if (!request) return yield* configuredMode;
  if (!request.isActive() || !request.record.mockCheckout) {
    return yield* failPreviewBackend({ reason: "configuration" });
  }
  return "mock" as const;
});
