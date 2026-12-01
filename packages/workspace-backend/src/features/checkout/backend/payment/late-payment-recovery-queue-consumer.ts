import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { Effect } from "effect";
import { LatePaymentRecoveryService } from "./late-payment-recovery.service";

export const processLatePaymentRecoveryMessage = Effect.fn(
  "latePaymentRecoveryQueue.processMessage"
)(function* (message: { readonly paymentAttemptId: PaymentAttemptId }) {
  const recovery = yield* LatePaymentRecoveryService;
  return yield* recovery.recover({
    paymentAttemptId: message.paymentAttemptId,
  });
});
