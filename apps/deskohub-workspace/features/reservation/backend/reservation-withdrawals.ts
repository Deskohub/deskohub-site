import { InvoiceCancellationService } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation.service";
import { ReservationCancellation } from "@deskohub/workspace-backend/features/reservation/backend/reservation-cancellation.service";
import { ReservationWithdrawalContracts } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawal-contracts";
import { ReservationWithdrawals as Withdrawals } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawals";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { SeatingMapReleaseGate } from "@/features/reservation/backend/seating-map-release-gate";
import { WorkspaceReservationService } from "@/features/reservation/backend/workspace-reservation.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";

export { ReservationWithdrawalAvailability } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawals";

/** The backend's reservation withdrawals with Vercel's Dotypos and release gate. */
export class ReservationWithdrawals extends Withdrawals {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        ReservationCancellation.Default.pipe(
          Layer.provide(WorkspaceReservationService.Default),
          Layer.provideMerge(WorkspaceReservationRepository.Default)
        ),
        ReservationWithdrawalContracts.ForProvidedDotypos,
        InvoiceCancellationService.LiveOverDatabase
      )
    ),
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        WorkspaceDotyposLayer,
        SeatingMapReleaseGate.Live
      )
    )
  );
}
