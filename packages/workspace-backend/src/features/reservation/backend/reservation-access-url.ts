import {
  reservationAccessPath,
  reservationInvoicePath,
} from "@deskohub/workspace-domain/features/reservation/routes";
import {
  getProtectedReservationPath,
  type ProtectedReservationPathInput,
  resolveProtectedReservationPath,
} from "./protected-reservation-path";

export const getReservationAccessPath = (
  input: ProtectedReservationPathInput
) => getProtectedReservationPath(reservationAccessPath, input);

export const resolveReservationAccessPath = (
  input: ProtectedReservationPathInput
) => resolveProtectedReservationPath(reservationAccessPath, input);

export const getReservationInvoicePath = (
  input: ProtectedReservationPathInput
) => getProtectedReservationPath(reservationInvoicePath, input);

export const resolveReservationInvoicePath = (
  input: ProtectedReservationPathInput
) => resolveProtectedReservationPath(reservationInvoicePath, input);
