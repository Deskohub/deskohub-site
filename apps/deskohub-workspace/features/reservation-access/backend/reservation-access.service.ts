import { reservationAccessServiceLive } from "@deskohub/workspace-backend/features/accounting/admin/invoice-administration.live";
import { ReservationAccessService as Service } from "@deskohub/workspace-backend/features/reservation-access/backend/reservation-access.service";

export {
  getReservationAccessInterval,
  ReservationAccessIssuanceError,
} from "@deskohub/workspace-backend/features/reservation-access/backend/reservation-access.service";

export class ReservationAccessService extends Service {
  static Live = reservationAccessServiceLive;
}
