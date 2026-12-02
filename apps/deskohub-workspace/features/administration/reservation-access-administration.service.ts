import { ReservationAccessAdministration as AccessAdministration } from "@deskohub/workspace-backend/features/administration/reservation-access-administration.service";
import { Layer } from "effect";
import { ReservationFulfillment } from "@/features/checkout/backend/fulfillment/reservation-fulfillment.service";
import { WorkspaceReservationService } from "@/features/reservation/backend/workspace-reservation.service";
import { ReservationAccessService } from "@/features/reservation-access";

export { ReservationAccessAdministrationError } from "@deskohub/workspace-backend/features/administration/reservation-access-administration.service";

/** The backend's reservation access administration over the app's integrations. */
export class ReservationAccessAdministration extends AccessAdministration {
  // A configuration that can't be read fails the operation as a defect, as
  // it failed the API's build before each operation built its own instance.
  static Live = this.perOperation(
    this.Default.pipe(
      Layer.provide(ReservationAccessService.Live),
      Layer.provide(WorkspaceReservationService.Live),
      Layer.provide(ReservationFulfillment.Live),
      Layer.orDie
    )
  );
}
