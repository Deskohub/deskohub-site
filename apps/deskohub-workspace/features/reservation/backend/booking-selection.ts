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
