import { ReservationAccessRepository as Repository } from "@deskohub/workspace-backend/features/reservation-access/backend/reservation-access.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";

export {
  type ReservationAccessGrantStatus,
  ReservationAccessStorageError,
} from "@deskohub/workspace-backend/features/reservation-access/backend/reservation-access.repository";

export class ReservationAccessRepository extends Repository {
  static Live = this.WithSecureRandom.pipe(
    Layer.provide(WorkspaceDatabase.Default)
  );
}
