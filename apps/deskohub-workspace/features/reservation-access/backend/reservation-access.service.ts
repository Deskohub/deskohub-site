import { ReservationAccessService as Service } from "@deskohub/workspace-backend/features/reservation-access/backend/reservation-access.service";
import { Layer } from "effect";
import { WorkspaceIgloohomeLayer } from "@/shared/backend/config/igloohome.config";
import { ReservationAccessRepository } from "./reservation-access.repository";

export {
  getReservationAccessInterval,
  ReservationAccessIssuanceError,
} from "@deskohub/workspace-backend/features/reservation-access/backend/reservation-access.service";

export class ReservationAccessService extends Service {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(ReservationAccessRepository.Live, WorkspaceIgloohomeLayer)
    )
  );
}
