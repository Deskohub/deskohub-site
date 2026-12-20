import {
  reservationAccessPath,
  reservationInvoicePath,
} from "@deskohub/workspace-domain/features/reservation/routes";
import {
  type ProtectedReservationPathInput,
  resolveProtectedReservationPath,
} from "./protected-reservation-path";

export const resolveReservationAccessPath = (
  input: ProtectedReservationPathInput
) => resolveProtectedReservationPath(reservationAccessPath, input);

export const resolveReservationInvoicePath = (
  input: ProtectedReservationPathInput
) => resolveProtectedReservationPath(reservationInvoicePath, input);
