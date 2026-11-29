import {
  type ILatePaymentVerificationService,
  LatePaymentVerificationService as Verification,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-verification.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { BackendService } from "@/shared/backend/backend-service";
import { PaymentAttemptRepository } from "../repositories/payment-attempt.repository";
import { liveOrderPaymentHandlers } from "./order-payment-handlers.service";
import { PaymentProvidersLive } from "./payment-providers";

export type { ILatePaymentVerificationService } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-verification.service";

/** The backend's late payment verification with Vercel's provider wiring. */
export class LatePaymentVerificationService extends BackendService<
  Verification,
  ILatePaymentVerificationService
>()("@deskohub-workspace/checkout/LatePaymentVerificationService") {
  static Default = Verification.Default;

  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        liveOrderPaymentHandlers,
        PaymentAttemptRepository.Default,
        PaymentProvidersLive
      )
    ),
    Layer.provide(WorkspaceDatabase.Default)
  );
}
