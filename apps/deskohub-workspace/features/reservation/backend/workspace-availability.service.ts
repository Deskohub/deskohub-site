import { AvailabilityClaims } from "@deskohub/workspace-backend/features/reservation/backend/availability-claims";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import {
  AvailabilityGates,
  WorkspaceAvailabilityService as AvailabilityService,
  WorkspaceAvailabilityLive,
} from "@deskohub/workspace-backend/features/reservation/backend/workspace-availability.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "@/features/passes/backend/cowork-passes-release-gate";
import { TeamTableInventory } from "@/features/team-table/backend/team-table-inventory";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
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

const availabilityGates = Layer.effect(
  AvailabilityGates,
  Effect.gen(function* () {
    const coworkPasses = yield* Effect.serviceOption(CoworkPassesReleaseGate);
    const teamTable = yield* Effect.serviceOption(TeamTableReleaseGate);
    return {
      coworkPasses: Option.match(coworkPasses, {
        onNone: () => Effect.succeed(false),
        onSome: (gate) => gate.isOpen,
      }),
      teamTable: Option.match(teamTable, {
        onNone: () => Effect.succeed(false),
        onSome: (gate) => gate.isOpen,
      }),
    };
  })
);

export class WorkspaceAvailabilityService extends AvailabilityService {
  static Default = WorkspaceAvailabilityLive.pipe(
    Layer.provide(
      Layer.merge(
        availabilityGates,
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
