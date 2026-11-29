import { Match } from "effect";
import type { CoworkReservationDetails } from "../reservation/cowork-reservation-pricing";
import type {
  MeetingRoomReservationDetails,
  MeetingRoomReservationPricingInput,
} from "../reservation/meeting-room-reservation-pricing";
import type { OfficeReservationPricingInput } from "../reservation/office-reservation-pricing";
import {
  getTableReservationDetails,
  type TableReservationDetails,
} from "../reservation/table-reservation-pricing";
import type { ReservationQuote } from "./reservation-quote-contract";
import type {
  CanonicalCoworkReservation,
  CoworkReservationQuote,
  CoworkReservationQuoteInput,
} from "./reservation-quote-cowork";
import {
  type CanonicalMeetingRoomReservation,
  getCanonicalMeetingRoomReservation,
} from "./reservation-quote-meeting-room";
import {
  type CanonicalOfficeReservation,
  getCanonicalOfficeReservation,
} from "./reservation-quote-office";

type AppliedDiscount = ReservationQuote["payment"]["discounts"][number];
type CanonicalAppliedDiscount = {
  readonly discount: {
    readonly id: AppliedDiscount["discount"]["id"];
    readonly label: AppliedDiscount["discount"]["label"];
    readonly adjustment: AppliedDiscount["discount"]["adjustment"];
    readonly expiresAt: string | null;
    readonly countdownStartsAt: string | null;
  };
  readonly subtotalBefore: AppliedDiscount["subtotalBefore"];
  readonly amount: AppliedDiscount["amount"];
  readonly subtotalAfter: AppliedDiscount["subtotalAfter"];
};
type CanonicalReservation =
  | CanonicalCoworkReservation
  | CanonicalMeetingRoomReservation
  | CanonicalOfficeReservation
  | TableReservationDetails;
type ReservationQuoteFingerprintReservation =
  | CoworkReservationDetails
  | CoworkReservationQuoteInput
  | MeetingRoomReservationDetails
  | MeetingRoomReservationPricingInput
  | OfficeReservationPricingInput
  | TableReservationDetails;

/**
 * The pricing facts of an application the customer accepts, in a fixed shape.
 * Staff-only metadata such as `staffLabel` stays out, so a quote signed before
 * it existed compares equal to its fresh equivalent.
 */
export const getCanonicalAppliedDiscount = (
  application: AppliedDiscount
): CanonicalAppliedDiscount => ({
  discount: {
    id: application.discount.id,
    label: application.discount.label,
    adjustment: Match.value(application.discount.adjustment).pipe(
      Match.discriminatorsExhaustive("kind")({
        percentage: (adjustment) => ({
          kind: adjustment.kind,
          basisPoints: adjustment.basisPoints,
        }),
        fixed: (adjustment) => ({
          kind: adjustment.kind,
          amount: adjustment.amount,
        }),
      })
    ),
    expiresAt: application.discount.expiresAt ?? null,
    countdownStartsAt: application.discount.countdownStartsAt ?? null,
  },
  subtotalBefore: application.subtotalBefore,
  amount: application.amount,
  subtotalAfter: application.subtotalAfter,
});

const getCanonicalReservation = (
  reservation: ReservationQuoteFingerprintReservation
): CanonicalReservation =>
  Match.value(reservation).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: () => ({ kind: "cowork" as const }),
      "meeting-room": getCanonicalMeetingRoomReservation,
      office: getCanonicalOfficeReservation,
      table: getTableReservationDetails,
    })
  );

const hashCanonicalPayload = (canonicalPayload: string): string =>
  Array.from(canonicalPayload)
    .reduce(
      (hash, character) =>
        Math.imul(hash ^ character.charCodeAt(0), 0x01000193) >>> 0,
      0x811c9dc5
    )
    .toString(16);

export const getReservationQuoteFingerprint = (
  reservation: ReservationQuoteFingerprintReservation,
  quote: Omit<ReservationQuote, "fingerprint"> &
    Pick<CoworkReservationQuote, "entryPack">
): string =>
  hashCanonicalPayload(
    JSON.stringify({
      reservation: getCanonicalReservation(reservation),
      items: quote.items,
      payment: {
        expectedPrice: quote.payment.expectedPrice,
        undiscountedPrice: quote.payment.undiscountedPrice,
        discounts: quote.payment.discounts.map(getCanonicalAppliedDiscount),
      },
      ...(quote.entryPack && {
        entryPack: {
          passId: quote.entryPack.passId,
          tier: quote.entryPack.tier,
          coveredAmount: quote.entryPack.coveredAmount,
        },
      }),
    })
  );
