import { CustomerAccountReservationOwnership } from "@deskohub/workspace-backend/features/account/backend/customer-account-reservation-ownership";
import { ReservationAuthorizationService as AuthorizationService } from "@deskohub/workspace-backend/features/reservation/backend/reservation-authorization.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { ReviewSandbox } from "@deskohub/workspace-backend/features/review-accounts/backend/review-sandbox.service";
import { Layer } from "effect";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { ReservationInvitees } from "@/features/reservation-invitees/backend/reservation-invitees.service";

export type {
  IReservationAuthorizationService,
  ReservationAuthorizationInput,
} from "@deskohub/workspace-backend/features/reservation/backend/reservation-authorization.service";
export { ReservationAuthorizationUnavailableError } from "@deskohub/workspace-backend/features/reservation/backend/reservation-authorization-error";

/** The backend's reservation authorization with the app's session and storage. */
export class ReservationAuthorizationService extends AuthorizationService {
  /**
   * The service deciding for the account the `CustomerAuthentication` the
   * caller provides reads, such as the customer API's session.
   */
  static ForProvidedAuthentication = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CustomerAccountReservationOwnership.ForProvidedAuthentication,
        WorkspaceReservationRepository.Live,
        ReviewSandbox.Live,
        ReservationInvitees.Default
      )
    )
  );

  /** The service deciding for the browser session's account. */
  static Live = this.ForProvidedAuthentication.pipe(
    Layer.provide(CustomerAuthentication.Default)
  );
}
