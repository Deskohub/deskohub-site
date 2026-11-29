import { PaymentRefundService } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-refund.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { PaymentRefundRepository } from "../repositories/payment-refund.repository";
import { PaymentProvidersLive } from "./payment-providers";

export {
  type IPaymentRefundService,
  PaymentRefundReconciliationError,
  PaymentRefundService,
  refundBatchOverrunWorstCase,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-refund.service";

/** The refund service against the deployment's database and providers. */
export const paymentRefundServiceLive = PaymentRefundService.Default.pipe(
  Layer.provide(PaymentRefundRepository.Default),
  Layer.provide(WorkspaceDatabase.Default),
  Layer.provide(PaymentProvidersLive)
);
