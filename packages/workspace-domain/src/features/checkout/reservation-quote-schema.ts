import { Schema } from "effect";
import {
  moneyCodec,
  moneyWithValue,
  nonNegativeMoneyCodec,
  positiveMoneyCodec,
} from "../../shared/money/money";
import { appliedDiscountCodec } from "../discounts/contracts";
import { orderIdSchema } from "../order/order";
import { passTiers } from "../passes/pass-offer";
import { meetingRoomReservationDurationSchema } from "../reservation/meeting-room-reservation-duration";
import {
  makeOfficeSeatsSchema,
  officeReservationDayCountSchema,
} from "../reservation/office-reservation";
import { getWorkspaceDate } from "../reservation/reservation-date";
import {
  tableDurationMinutesSchema,
  tableSeatsSchema,
} from "../reservation/table-reservation-product";
import { workspaceCoworkTiers } from "./product-catalog";

export const reservationQuotePaymentSchema = Schema.Struct({
  expectedPrice: nonNegativeMoneyCodec,
  undiscountedPrice: nonNegativeMoneyCodec,
  discounts: Schema.Array(appliedDiscountCodec),
});

export type ReservationQuotePayment = typeof reservationQuotePaymentSchema.Type;

export const makeReservationQuoteSchema = <Items extends Schema.Top>(
  items: Items
) =>
  Schema.Struct({
    items,
    fingerprint: Schema.NonEmptyString,
    payment: reservationQuotePaymentSchema,
  });

const coworkProductQuoteItemSchema = Schema.Struct({
  type: Schema.Literal("cowork"),
  tier: Schema.Literals(workspaceCoworkTiers),
  amount: moneyCodec,
});

const coworkCoffeeQuoteItemSchema = Schema.Struct({
  type: Schema.Literal("coffee"),
  amount: moneyCodec,
});

const coworkWorkstationQuoteItemSchema = Schema.Struct({
  type: Schema.Literal("workstation"),
  amount: moneyCodec,
});

export const coworkReservationQuoteItemSchema = Schema.Union([
  coworkProductQuoteItemSchema,
  coworkCoffeeQuoteItemSchema,
  coworkWorkstationQuoteItemSchema,
]);

const coworkQuoteSchema = makeReservationQuoteSchema(
  Schema.Union([
    Schema.Tuple([coworkProductQuoteItemSchema]),
    Schema.Tuple([coworkProductQuoteItemSchema, coworkCoffeeQuoteItemSchema]),
    Schema.Tuple([
      coworkProductQuoteItemSchema,
      coworkWorkstationQuoteItemSchema,
    ]),
  ])
);

const coworkEntryPackCoverageSchema = Schema.Struct({
  passId: orderIdSchema,
  tier: Schema.Literals(passTiers),
  coveredAmount: nonNegativeMoneyCodec,
});

export const coworkReservationQuoteSchema = Schema.Struct({
  ...coworkQuoteSchema.fields,
  entryPack: Schema.optionalKey(coworkEntryPackCoverageSchema),
}).annotate({
  identifier: "CoworkReservationQuote",
  description: "Authoritative cowork reservation price quote.",
});

export type CoworkReservationQuote = typeof coworkReservationQuoteSchema.Type;

export const meetingRoomReservationQuoteItemSchema = Schema.Struct({
  type: Schema.Literal("meeting-room"),
  duration: meetingRoomReservationDurationSchema,
  amount: moneyCodec,
});

export const meetingRoomReservationQuoteSchema = makeReservationQuoteSchema(
  Schema.Tuple([meetingRoomReservationQuoteItemSchema])
);

export type MeetingRoomReservationQuote =
  typeof meetingRoomReservationQuoteSchema.Type;

export const officeReservationQuoteItemSchema = Schema.Struct({
  type: Schema.Literal("office"),
  dayCount: officeReservationDayCountSchema,
  seats: makeOfficeSeatsSchema(),
  accessAmount: positiveMoneyCodec,
  seatAmount: positiveMoneyCodec,
  amount: moneyCodec,
});

export const officeReservationQuoteSchema = makeReservationQuoteSchema(
  Schema.Tuple([officeReservationQuoteItemSchema])
);

export type OfficeReservationQuote = typeof officeReservationQuoteSchema.Type;

const tableBaseQuoteItemSchema = Schema.Struct({
  type: Schema.Literal("table-base"),
  seats: tableSeatsSchema,
  amount: positiveMoneyCodec,
});

const tableUsageQuoteItemSchema = Schema.Struct({
  type: Schema.Literal("table-usage"),
  durationMinutes: tableDurationMinutesSchema,
  amount: nonNegativeMoneyCodec,
});

export const tableReservationQuoteItemSchema = Schema.Union([
  tableBaseQuoteItemSchema,
  tableUsageQuoteItemSchema,
]);

export const tableReservationQuoteSchema = makeReservationQuoteSchema(
  Schema.Tuple([tableBaseQuoteItemSchema, tableUsageQuoteItemSchema])
);

export type TableReservationQuote = typeof tableReservationQuoteSchema.Type;

/** Every booked seat's price for the days booked: one seat's price per seat. */
export const getOfficeSeatsAmount = ({
  seatAmount,
  seats,
}: Pick<OfficeReservationQuote["items"][0], "seatAmount" | "seats">) =>
  moneyWithValue(seatAmount.value * seats, seatAmount);

/** The discount included in the expected price; zero without one. */
export const getReservationQuoteDiscount = ({
  expectedPrice,
  undiscountedPrice,
}: Pick<ReservationQuotePayment, "expectedPrice" | "undiscountedPrice">) =>
  moneyWithValue(undiscountedPrice.value - expectedPrice.value, expectedPrice);

/**
 * The last Prague day the quote's discounts can be booked: the day the
 * earliest expiring one ends on. Absent when no included discount expires.
 */
export const getReservationQuoteDiscountLastDay = ({
  discounts,
}: Pick<ReservationQuotePayment, "discounts">) => {
  const expiries = discounts.flatMap(({ discount }) =>
    discount.expiresAt ? [Temporal.Instant.from(discount.expiresAt)] : []
  );
  const earliest = expiries.reduce<Temporal.Instant | undefined>(
    (current, expiry) =>
      current && Temporal.Instant.compare(current, expiry) <= 0
        ? current
        : expiry,
    undefined
  );

  // The expiry is exclusive, so the last bookable day is the one before it.
  return (
    earliest &&
    getWorkspaceDate(earliest.subtract({ nanoseconds: 1 })).toString()
  );
};
