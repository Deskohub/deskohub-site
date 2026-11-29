export {
  createReservationAccessCookieCapability,
  getReservationAccessCookieName,
  openReservationAccessCookie,
  type ReservationAccessCookieOptions,
  readReservationAccessCookie,
  reservationAccessCookieMaxAgeMilliseconds,
  reservationAccessCookieMaxAgeSeconds,
  sealReservationAccessCookie,
  writeReservationAccessCookie,
} from "@deskohub/workspace-backend/features/reservation/backend/reservation-access-cookie";
export {
  parseCanonicalReservationAccessUrl,
  parseCanonicalReservationStatusUrl,
} from "./canonical-reservation-url";
