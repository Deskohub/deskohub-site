import { WorkspaceReservationRepository as Repository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";

export {
  type CreateWorkspaceReservationDraftInput,
  type CustomerReservationRecord,
  decodeOptionalWorkspaceReservation,
  type ExpectedReservationHold,
  ensureUpdated,
  entryPackAttachCancellationFailureCode,
  type IWorkspaceReservationRepository,
  type PendingPassDayCapacity,
  type RequestedCancellationCause,
  type RequestedCancellationRefund,
  reservationLogFields,
  retryReacquirableCancellationCauses,
  type WorkspaceReservation,
  WorkspaceReservationSessionTakenError,
  WorkspaceReservationStateError,
} from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";

export class WorkspaceReservationRepository extends Repository {
  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
