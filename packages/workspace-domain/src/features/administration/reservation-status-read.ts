import type { AdministrationReservationStatusFilter } from "@deskohub/workspace-admin-api";

/** A status group a reservation condition reads, or `booked` without one. */
export type ReservationStatusRead =
  | AdministrationReservationStatusFilter
  | "booked";
