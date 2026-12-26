import { ReservationCancellation as Cancellation } from "@deskohub/workspace-backend/features/reservation/backend/reservation-cancellation.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceReservationService } from "@/features/reservation/backend/workspace-reservation.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";

export type { ReservationCancellationInput } from "@deskohub/workspace-backend/features/reservation/backend/reservation-cancellation.service";

/** The backend's reservation cancellation with Vercel's Dotypos and release gate. */
export class ReservationCancellation extends Cancellation {
  static Live = this.Default.pipe(
    Layer.provide(WorkspaceReservationService.Live),
    Layer.provide(WorkspaceReservationRepository.Default),
    Layer.provide(WorkspaceDatabase.Default),
    Layer.provide(WorkspaceDotyposLayer)
  );
}
