import { ReservationHolds as HoldService } from "@deskohub/workspace-backend/features/reservation/backend/reservation-holds.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { CheckoutAnalytics } from "@/features/checkout/backend/analytics";
import { ReservationHoldCleanupScheduleService } from "@/features/checkout/backend/holds/reservation-hold-cleanup-queue.service";
import { WorkspaceTableAssignmentService } from "@/features/checkout/backend/reservation";
import { CoworkPassesReleaseGateForRun } from "@/features/passes/backend/cowork-passes-release-gate";
import { PassDayMoves } from "@/features/passes/backend/unlimited-pass-day-moves";
import { WorkspaceReservationRepository } from "@/features/reservation/backend/workspace-reservation.repository";
import { TeamTableBookingCapacityLive } from "@/features/team-table/backend/team-table-booking-capacity";
import { TeamTableHoldClaims } from "@/features/team-table/backend/team-table-hold-claims";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";

export type { ReservationHold } from "@deskohub/workspace-backend/features/reservation/backend/reservation-holds.service";

export class ReservationHolds extends HoldService {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabaseAdvisoryLock.Default,
        WorkspaceReservationRepository.Live,
        TeamTableBookingCapacityLive,
        WorkspaceTableAssignmentService.Default.pipe(
          Layer.provide(CoworkPassesReleaseGateForRun),
          Layer.provide(PassDayMoves.Default),
          Layer.provide(WorkspaceReservationRepository.Live),
          Layer.provide(WorkspaceDatabase.Default),
          Layer.provide(WorkspaceDatabaseAdvisoryLock.Default),
          Layer.provide(WorkspaceDotyposLayer)
        ),
        ReservationHoldCleanupScheduleService.Default.pipe(
          Layer.provide(VercelQueuePublisher)
        ),
        CheckoutAnalytics.Live,
        TeamTableHoldClaims.Default.pipe(
          Layer.provide(
            Layer.merge(WorkspaceDatabase.Default, WorkspaceDotyposLayer)
          )
        ),
        WorkspaceDotyposLayer,
        SealedStateKeys.Default
      )
    )
  );
}
