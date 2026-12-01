import { ReservationAccessService as Capability } from "@deskohub/workspace-backend/features/reservation/backend/reservation-access.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceCheckoutAccessCodeService } from "@/features/checkout/backend/reservation/access-code.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { ReservationAuthorizationService } from "./reservation-authorization.service";

export type {
  IReservationAccessService,
  ReservationAccessViewModel,
} from "@deskohub/workspace-backend/features/reservation/backend/reservation-access-reader";

/** The backend's door codes with the app's storage and Dotypos. */
export class ReservationAccessService extends Capability {
  /**
   * The service deciding who may see a code through `authorization`, such as
   * one reading the customer API's session.
   */
  static withAuthorization = <E, R>(
    authorization: Layer.Layer<ReservationAuthorizationService, E, R>
  ) =>
    this.Default.pipe(
      Layer.provide(WorkspaceReservationRepository.Default),
      Layer.provide(authorization),
      Layer.provide(WorkspaceDatabase.Default),
      Layer.provide(WorkspaceDotyposLayer),
      Layer.provide(WorkspaceCheckoutAccessCodeService.Live)
    );

  static Live = this.withAuthorization(ReservationAuthorizationService.Live);
}
