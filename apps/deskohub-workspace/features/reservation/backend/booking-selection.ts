import { loadAdvisoryTeamTableSeatCapacities } from "@deskohub/workspace-backend/features/team-table/backend/team-table-advisory-capacity";
import {
  getCoworkAdvertisedPriceReservation,
  isCoworkOpenSpaceDayCutoffReached,
} from "@deskohub/workspace-domain/features/reservation/cowork-reservation.i18n";
import { meetingRoomStartDateTimeSchema } from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation.i18n";
import { getOfficeReservationMaximumDayCount } from "@deskohub/workspace-domain/features/reservation/office-reservation.i18n";
import type { ReservationSelection } from "@deskohub/workspace-domain/features/reservation/selection-path";
import {
  getTableAdvertisedPriceReservation,
  type TableReservationDetails,
} from "@deskohub/workspace-domain/features/reservation/table-reservation";
import { Data, Effect, Match, Option, Schema } from "effect";
import type { AdvertisedPriceRequest } from "@/features/checkout/advertised-price";
import {
  type CoworkCoffeeAddonAvailability,
  getCoworkTierCoffeeAddon,
  getCoworkTierWorkstationAddon,
  isWorkspaceCoworkCurrentProductTier,
  isWorkspaceProductMonitorOption,
  type WorkspaceCoworkCurrentTier,
  type WorkspaceProductMonitorOption,
  workspaceCoworkCurrentTiers,
} from "@/features/checkout/product-catalog";
import type { Locale } from "@/features/i18n";
import { loadAdvisoryOfficeSeatCapacity } from "@/features/office/backend/office-advisory-seat-capacity";
import { OfficeReleaseGate } from "@/features/office/backend/office-release-gate";
import { OvernightStayReleaseGate } from "@/features/reservation/backend/overnight-stay-release-gate";
import {
  type BookableDates,
  getBookableDates,
} from "@/features/reservation/bookable-dates";
import { getBookedSelection } from "@/features/reservation/booked-selection";
import {
  type CoworkStay,
  isOvernightCoworkStay,
  overnightCoworkStayTier,
} from "@/features/reservation/cowork-stay";
import { getMeetingRoomDurationAdvertisedPriceRequests } from "@/features/reservation/meeting-room-advertised-price";
import {
  getMeetingRoomReservationDuration,
  getMeetingRoomReservationDurationKey,
  isMeetingRoomWholeDayReservationDuration,
  type MeetingRoomReservationDuration,
  type MeetingRoomReservationDurationKey,
} from "@/features/reservation/meeting-room-reservation-duration";
import {
  getEarliestMeetingRoomStartDateTime,
  getMeetingRoomReservationInterval,
} from "@/features/reservation/meeting-room-reservation-time";
import { getOfficeAdvertisedPriceRequest } from "@/features/reservation/office-advertised-price";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import { hasReservationIntervalEnded } from "@/features/reservation/reservation-interval";
import type { ReservationInterval } from "@/features/reservation/reservation-interval-domain";
import {
  coworkReservationKind,
  meetingRoomReservationKind,
  officeReservationKind,
  tableReservationKind,
  type WorkspaceReservationKind,
} from "@/features/reservation/reservation-kind";
import {
  getTableReservationInterval,
  isTableReservationBookable,
} from "@/features/reservation/table-reservation-time";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
import {
  getPlainDatesBetween,
  type PlainDate,
  plainDateStringSchema,
} from "@/shared/utils/temporal";
// Registers the Next.js flag sources that the selection's release gates decide over.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  type BookingSelectionField,
  type BookingSelectionInput,
  BookingSelectionRejected,
  type BookingSelectionRejection,
  ensureCoworkStayOpen,
  ensureOfficeOpen,
  getRebookingSelection,
  getRequestedCoworkTiers,
  getStoredRebookingSelection,
  isCoworkOfferOpen,
  type QuoteSelection,
  type RebookingSelection,
  resolveBookingQuoteSelection,
  resolveCoworkDates,
  resolveMeetingRoomSelection,
  resolveOfficeRange,
  type SelectedReservation,
} from "@deskohub/workspace-backend/features/reservation/backend/booking-selection";
