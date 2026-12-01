import type {
  bookedSelectionSourceSchema,
  CheckoutStatusSnapshot,
} from "@deskohub/workspace-domain/features/checkout/checkout-status-snapshot";
import type { ReservationSelection } from "@deskohub/workspace-domain/features/reservation/selection-path";
import type { RebookingSelection } from "@/features/reservation/backend/booking-selection";

export type BookedSelectionSource = typeof bookedSelectionSourceSchema.Type;

type WithBookedSelections<Status> = Status extends {
  readonly status: "not_found";
}
  ? Status
  : Omit<Status, "retrySelectionSource" | "bookedSelectionSource"> & {
      /** The booked selection a retry status reopens on the reservation page. */
      readonly retrySelection?: ReservationSelection;
      /**
       * What booking the order's reservation again sends, read from the same
       * stored details and Dotypos reservation as the summary.
       */
      readonly bookedSelection?: RebookingSelection;
      /**
       * Marks a review account's sample or simulated hold, which nothing was
       * reserved or charged for and which has no access code.
       */
      readonly reviewSandbox?: true;
    };

/** An order's checkout status as its pages show it, with reservation links. */
export type CheckoutStatusViewModel =
  WithBookedSelections<CheckoutStatusSnapshot>;
