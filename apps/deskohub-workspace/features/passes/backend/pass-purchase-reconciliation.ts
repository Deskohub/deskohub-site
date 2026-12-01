import "server-only";

import { runPassPurchaseReconciliation as runReconciliation } from "@deskohub/workspace-backend/features/passes/backend/pass-purchase-reconciliation";
import { PassDayMoves } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-day-moves";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { OpenSpaceTableMoves } from "@deskohub/workspace-backend/features/team-table/backend/open-space-table-moves";
import { TeamTableHoldClaims } from "@deskohub/workspace-backend/features/team-table/backend/team-table-hold-claims";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { PassReservationCancellerLive } from "@/features/administration/pass-reservation-canceller";
import { liveOrderPaymentHandlers } from "@/features/checkout/backend/payment/order-payment-handlers.service";
import { PaymentProvidersLive } from "@/features/checkout/backend/payment/payment-providers";
import { ProviderPaymentFinalizationService } from "@/features/checkout/backend/payment/provider-payment-finalization.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";

export {
  reconcilePassPurchases,
  reconcileUnlimitedPassReleases,
} from "@deskohub/workspace-backend/features/passes/backend/pass-purchase-reconciliation";

/** The pass-purchase reconciliation run with this runtime's services. */
export const runPassPurchaseReconciliation = (
  input: Parameters<typeof runReconciliation>[0]
) =>
  runReconciliation(input).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mergeAll(
          PassDayMoves.Default,
          OpenSpaceTableMoves.Default,
          TeamTableHoldClaims.Default
        ).pipe(
          Layer.provideMerge(WorkspaceReservationRepository.Live),
          Layer.provide(WorkspaceDatabase.Default),
          Layer.provide(WorkspaceDatabaseAdvisoryLock.Default),
          Layer.provide(WorkspaceDotyposLayer)
        ),
        WorkspaceDatabase.Default,
        WorkspaceDatabaseAdvisoryLock.Default,
        WorkspaceDotyposLayer,
        PassReservationCancellerLive,
        liveOrderPaymentHandlers,
        PaymentProvidersLive,
        ProviderPaymentFinalizationService.Live
      )
    )
  );
