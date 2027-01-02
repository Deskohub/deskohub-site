import "server-only";

import {
  checkoutPaymentProviderMode as configuredMode,
  paymentProviderSettings as configuredPayments,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-provider-selection";
import { Effect } from "effect";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { failPreviewBackend } from "@/shared/rpc/workspace-backend-preview.server";

export { selectCheckoutPaymentProvider } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-provider-selection";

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
