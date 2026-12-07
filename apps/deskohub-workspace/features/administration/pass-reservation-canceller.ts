import "server-only";

import { passReservationCancellerOver } from "@deskohub/workspace-backend/features/administration/pass-reservation-cancellation";
import { ReservationAdministrationService } from "./reservation-administration.service";

/** Pass changes cancel released bookings through the reservation administration. */
export const PassReservationCancellerLive = passReservationCancellerOver(
  ReservationAdministrationService.Live
);
