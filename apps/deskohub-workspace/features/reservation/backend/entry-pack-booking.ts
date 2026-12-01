// Registers the Next.js flag sources that the cowork passes gate decides over.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  buildEntryPackBookingQuote,
  buildEntryPackHoldAdvertisement,
  requireCoworkPassesRelease,
} from "@deskohub/workspace-backend/features/reservation/backend/entry-pack-booking-quote";
