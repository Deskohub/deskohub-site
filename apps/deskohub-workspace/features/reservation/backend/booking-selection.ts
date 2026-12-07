// Registers the Next.js flag sources that the selection's release gates decide over.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  type BookingSelectionInput,
  getRebookingSelection,
  getStoredRebookingSelection,
  resolveBookingQuoteSelection,
  resolveMeetingRoomSelection,
  type SelectedReservation,
} from "@deskohub/workspace-backend/features/reservation/backend/booking-selection";
