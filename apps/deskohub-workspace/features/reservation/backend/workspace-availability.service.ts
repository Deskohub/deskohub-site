import { AvailabilityClaims } from "@deskohub/workspace-backend/features/reservation/backend/availability-claims";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import {
  AvailabilityGates,
  WorkspaceAvailabilityService as AvailabilityService,
  WorkspaceAvailabilityLive,
} from "@deskohub/workspace-backend/features/reservation/backend/workspace-availability.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CoworkPassesReleaseGateForRun } from "@/features/passes/backend/cowork-passes-release-gate";
import { TeamTableInventory } from "@/features/team-table/backend/team-table-inventory";
import { TeamTableReleaseGateForRun } from "@/features/team-table/backend/team-table-release-gate-run";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { SharedAvailabilityInventoryLive } from "./availability-inventory-cache.server";

export {
  AvailabilityQueryInvalid,
  type AvailabilityReservation,
  type IWorkspaceAvailabilityService,
  TeamTableAvailabilityClosed,
  type WorkspaceAvailabilityOccupancyExclusion,
  WorkspaceTableUnavailableError,
} from "@deskohub/workspace-backend/features/reservation/backend/workspace-availability.service";

export class WorkspaceAvailabilityService extends AvailabilityService {
  static Default = WorkspaceAvailabilityLive.pipe(
    Layer.provide(
      Layer.merge(
        AvailabilityGates.FromReleaseGates,
        Layer.effect(
          AvailabilityClaims,
          Effect.map(WorkspaceReservationRepository, (repository) => repository)
        )
      )
    )
  );

  /** Serves advisory availability from the shared inventory snapshot. */
  static Live = this.Default.pipe(
    Layer.provide(SharedAvailabilityInventoryLive),
    Layer.provide(GoogleCalendarWorkspaceLimitationsService.Live),
    Layer.provide(WorkspaceDotyposLayer),
    Layer.provide(CoworkPassesReleaseGateForRun),
    Layer.provide(TeamTableReleaseGateForRun),
    Layer.provide(
      TeamTableInventory.Default.pipe(Layer.provide(WorkspaceDatabase.Default))
    ),
    Layer.provide(
      WorkspaceReservationRepository.Default.pipe(
        Layer.provide(WorkspaceDatabase.Default)
      )
    )
  );
}
