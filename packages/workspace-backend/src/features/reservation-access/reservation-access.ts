import type { AlgoPin } from "@deskohub/igloohome";
import type { ReservationAccessGrantId } from "@deskohub/workspace-domain/features/reservation-access/reservation-access";

export interface IssuedReservationAccess {
  readonly grantId: ReservationAccessGrantId;
  readonly accessCode: AlgoPin;
  readonly accessStartsAt: Temporal.Instant;
  readonly accessEndsAt: Temporal.Instant;
}
