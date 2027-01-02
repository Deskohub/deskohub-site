import type { CustomerReservationSettlement } from "@deskohub/workspace-customer-api";
import type { CustomerReservationProduct } from "@deskohub/workspace-domain/features/account/reservation-product-name";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { WithdrawalAvailability } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-read-model";
import { parseInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Option } from "effect";
import type { RebookingSelection } from "../reservation/backend/booking-selection";
import type { ReservationOnSiteDetails } from "../reservation/backend/reservation-on-site-details";
import { orderReservationLists } from "../reservation/reservation-list-order";

export type CustomerReservationStatus =
  | "cancelled"
  | "confirmed"
  | "pending"
  | "requires-attention";

/**
 * The other party of a reservation in the account history: the customer the
 * account booked it for, or the account that booked it for the account's own
 * customer. A name that could not be read is null, and a deleted author is
 * never named.
 */
export type CustomerReservationParty =
  | { readonly kind: "booked-for"; readonly customerName: string | null }
  | { readonly kind: "booked-by"; readonly authorName: string | null }
  | { readonly kind: "booked-by-deleted-account" };

export type CustomerReservationSummary = {
  readonly id: string;
  readonly workspaceReservationId?: WorkspaceReservationId;
  /**
   * Marks a review account's sample or simulated hold: it has a status page
   * but never an access code.
   */
  readonly reviewSandbox?: true;
  /**
   * The current coverage of the visit's price, apart from `status` and the
   * order's payment status: with money, free, or from an Entry pack. Absent
   * when none applies: a booking with no website order, an unpaid or fully
   * refunded order, an Unlimited pass day, or an Entry pack claim released
   * without being used.
   */
  readonly settlement?: CustomerReservationSettlement;
  /** Absent when the account's own customer booked it for itself. */
  readonly party?: CustomerReservationParty;
  readonly product: CustomerReservationProduct;
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  /**
   * When the customer of a meeting room booked with early setup may arrive,
   * before `startsAt`.
   */
  readonly setupStartsAt?: string;
  readonly seats: number | null;
  readonly status: CustomerReservationStatus;
  /**
   * The catalog name of `product` in the history's locale, so every client
   * names a booking alike.
   */
  readonly productName?: string;
  /**
   * When the door code of a website order works: the span Dotypos holds,
   * early setup included, which the code's issuance covers. Absent while
   * that span can't be read.
   */
  readonly accessStartsAt?: string;
  readonly accessEndsAt?: string;
  /**
   * The booking that books this reservation again, when its stored product
   * can still be booked.
   */
  readonly bookedSelection?: RebookingSelection;
  /**
   * The door code of a confirmed booking whose access starts by today in
   * Prague and hasn't ended, when a history that resolves codes could show it.
   */
  readonly todayAccess?: {
    readonly code: string;
    readonly accessStartsAt: string;
    readonly accessEndsAt: string;
  };
  /**
   * The online withdrawal entry point of a paid, confirmed booking the
   * account authored, while the withdrawal function is released.
   */
  readonly withdrawal?: WithdrawalAvailability;
  /**
   * The table and Wi-Fi of a confirmed website booking, as its confirmation
   * email sends them, when the history's caller provides them.
   */
  readonly onSite?: ReservationOnSiteDetails;
};

export type CustomerReservationGroups = {
  readonly current: readonly CustomerReservationSummary[];
  readonly past: readonly CustomerReservationSummary[];
  readonly unavailable: readonly CustomerReservationSummary[];
};

export type CustomerReservationHistory =
  | { readonly kind: "available"; readonly groups: CustomerReservationGroups }
  | {
      readonly kind: "unavailable";
      readonly reason:
        | "email-unverified"
        | "link-required"
        | "provider-unavailable";
    };

/**
 * Groups a customer's reservations for the account history. Cancelled
 * reservations always count as past, a reservation is current until its exact
 * end instant, and a missing or unparseable end date leaves the reservation
 * undated in the unavailable group instead of crashing the page. The current
 * ones come soonest first and the past ones latest first
 * (`orderReservationLists`), whatever order they arrive in.
 */
export const groupCustomerReservations = (
  reservations: readonly CustomerReservationSummary[],
  now: Temporal.Instant = Temporal.Now.instant()
): CustomerReservationGroups => {
  const current: CustomerReservationSummary[] = [];
  const past: CustomerReservationSummary[] = [];
  const unavailable: CustomerReservationSummary[] = [];

  for (const reservation of reservations) {
    const end = reservation.endsAt
      ? Option.getOrNull(parseInstant(reservation.endsAt))
      : null;
    if (!end) {
      unavailable.push(reservation);
    } else if (
      reservation.status === "cancelled" ||
      Temporal.Instant.compare(end, now) <= 0
    ) {
      past.push(reservation);
    } else {
      current.push(reservation);
    }
  }
  return {
    ...orderReservationLists({ current, past }, ({ startsAt }) =>
      startsAt ? Option.getOrNull(parseInstant(startsAt)) : null
    ),
    unavailable,
  };
};
