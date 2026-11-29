export {
  administrationForcedPaymentCancellationFailureCode,
  type IPaymentLifecycleRepository,
  PaymentLifecycleRepository,
  type PaymentLifecycleRepositoryError,
  persistDiscountApplications,
  reserveCommittedClaims,
  validateDiscountCommitment,
  validateInternalPaymentCommitment,
} from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-lifecycle.repository";

import { PaymentLifecycleRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-lifecycle.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { AccountingStorage } from "@/features/accounting/backend/accounting-storage";

export const livePaymentLifecycleRepository =
  PaymentLifecycleRepository.Default.pipe(
    Layer.provide(
      Layer.merge(AccountingStorage.Live, WorkspaceDatabase.Default)
    )
  );
