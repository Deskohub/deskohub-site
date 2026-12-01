import { PaymentRetryHoldService as RetryHold } from "@deskohub/workspace-backend/features/checkout/backend/holds/payment-retry-hold.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { CoworkPassesReleaseGateForRun } from "@/features/passes/backend/cowork-passes-release-gate";
import { WorkspaceAvailabilityService } from "@/features/reservation/backend/workspace-availability.service";
import { TeamTableBookingCapacityLive } from "@/features/team-table/backend/team-table-booking-capacity";
import { TeamTableHoldClaims } from "@/features/team-table/backend/team-table-hold-claims";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import { PaymentAttemptRepository } from "../repositories/payment-attempt.repository";
import { WorkspaceTableAssignmentService } from "../reservation/workspace-table-assignment.service";
import { ReservationHoldCleanupScheduleService } from "./reservation-hold-cleanup-queue.service";
import { UnpaidHoldRelease } from "./unpaid-hold-release.service";

export class PaymentRetryHoldService extends RetryHold {
  static Live = this.Default.pipe(
    Layer.provide(TeamTableBookingCapacityLive),
    Layer.provide(
      TeamTableHoldClaims.Default.pipe(
        Layer.provide(
          Layer.merge(WorkspaceDatabase.Default, WorkspaceDotyposLayer)
        )
      )
    ),
    Layer.provide(CoworkPassesReleaseGateForRun),
    Layer.provide(UnpaidHoldRelease.Default),
    Layer.provide(
      Layer.mergeAll(
        WorkspaceReservationRepository.Default,
        LatePaymentRecoveryRepository.Default,
        PaymentAttemptRepository.Default
      ).pipe(Layer.provide(WorkspaceDatabase.Default))
    ),
    Layer.provide(WorkspaceAvailabilityService.Live),
    Layer.provide(
      WorkspaceTableAssignmentService.Default.pipe(
        Layer.provide(WorkspaceReservationRepository.Live),
        Layer.provide(WorkspaceDotyposLayer)
      )
    ),
    Layer.provide(
      ReservationHoldCleanupScheduleService.Default.pipe(
        Layer.provide(VercelQueuePublisher)
      )
    ),
    Layer.provide(WorkspaceDatabaseAdvisoryLock.Default),
    Layer.provide(WorkspaceDotyposLayer)
  );
}
