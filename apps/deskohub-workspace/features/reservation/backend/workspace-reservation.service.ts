import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import {
  type IWorkspaceReservationService,
  WorkspaceReservationService as Reservations,
} from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { SeatingMapReleaseGate } from "@/features/reservation/backend/seating-map-release-gate";
import { BackendService } from "@/shared/backend/backend-service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";

export {
  getDotyposReservationAccessTiming,
  type IWorkspaceReservationService,
  type WorkspaceReservationDetails,
  WorkspaceReservationDetailsError,
} from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.service";

/** The backend's reservation service with Vercel's Dotypos and release gate. */
export class WorkspaceReservationService extends BackendService<
  Reservations,
  IWorkspaceReservationService
>()("@deskohub-workspace/reservation/WorkspaceReservationService") {
  static Default = Reservations.Default;

  static Live = this.Default.pipe(
    Layer.provide(WorkspaceReservationRepository.Default),
    Layer.provide(WorkspaceDatabase.Default),
    Layer.provide(WorkspaceDotyposLayer),
    Layer.provide(SeatingMapReleaseGate.Live)
  );
}
