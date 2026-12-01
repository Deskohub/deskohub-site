import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { WorkspaceAvailabilityService } from "@/features/reservation/backend/workspace-availability.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { OpenSpaceTableMoves } from "./open-space-table-moves";

export {
  readDisplacedTeamTableHold,
  type TeamTableBookingCapacity,
  type TeamTablePaymentCapacity,
  withTeamTableBookingCapacity,
  withTeamTablePaymentCapacity,
} from "@deskohub/workspace-backend/features/team-table/backend/team-table-booking-capacity";

export const TeamTableBookingCapacityLive = Layer.mergeAll(
  WorkspaceAvailabilityService.Live,
  WorkspaceDatabaseAdvisoryLock.Default,
  OpenSpaceTableMoves.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        WorkspaceDatabaseAdvisoryLock.Default,
        WorkspaceReservationRepository.Live,
        WorkspaceDotyposLayer
      )
    )
  )
);
