import { Match, Schema } from "effect";
import { plainDateStringSchema } from "../../shared/utils/temporal";
import type {
  WorkspaceCoworkProductTier,
  WorkspaceProductMonitorOption,
} from "../checkout/product-catalog";
import {
  normalizedBasicCoworkReservationProductSchema,
  normalizedOpenSpaceCoworkReservationProductSchema,
  normalizedPlusCoworkReservationProductSchema,
  normalizedProfiCoworkReservationProductSchema,
  normalizedReservedDeskCoworkReservationProductSchema,
} from "./cowork-reservation-product";
import type { normalizedCoworkReservationOrderSchema } from "./normalized-reservation-order";
import { coworkReservationKind } from "./reservation-kind";

type NormalizedCoworkReservationOrder =
  typeof normalizedCoworkReservationOrderSchema.Type;

const coworkReservationDetailsDateSchema = Schema.toEncoded(
  plainDateStringSchema
);

const openSpaceCoworkReservationDetailsSchema = Schema.Struct({
  kind: Schema.Literal(coworkReservationKind),
  ...normalizedOpenSpaceCoworkReservationProductSchema.fields,
  date: coworkReservationDetailsDateSchema,
  /**
   * Present only for an overnight stay. Checkout details carry it into hold
   * creation; stored details never do.
   */
  stay: Schema.optionalKey(Schema.Literal("overnight")),
});

const reservedDeskCoworkReservationDetailsSchema = Schema.Struct({
  kind: Schema.Literal(coworkReservationKind),
  ...normalizedReservedDeskCoworkReservationProductSchema.fields,
  date: coworkReservationDetailsDateSchema,
  /**
   * Present only for an overnight stay. Checkout details carry it into hold
   * creation; stored details never do.
   */
  stay: Schema.optionalKey(Schema.Literal("overnight")),
});

const basicCoworkReservationDetailsSchema = Schema.Struct({
  kind: Schema.Literal(coworkReservationKind),
  ...normalizedBasicCoworkReservationProductSchema.fields,
  date: coworkReservationDetailsDateSchema,
});

const plusCoworkReservationDetailsSchema = Schema.Struct({
  kind: Schema.Literal(coworkReservationKind),
  ...normalizedPlusCoworkReservationProductSchema.fields,
  date: coworkReservationDetailsDateSchema,
});

const profiCoworkReservationDetailsSchema = Schema.Struct({
  kind: Schema.Literal(coworkReservationKind),
  ...normalizedProfiCoworkReservationProductSchema.fields,
  date: coworkReservationDetailsDateSchema,
});

export const coworkReservationDetailsSchema = Schema.Union([
  openSpaceCoworkReservationDetailsSchema,
  reservedDeskCoworkReservationDetailsSchema,
  basicCoworkReservationDetailsSchema,
  plusCoworkReservationDetailsSchema,
  profiCoworkReservationDetailsSchema,
]).annotate({
  identifier: "CoworkReservationDetails",
  description: "PII-free cowork reservation projection for external consumers.",
});

export type CoworkReservationDetails =
  typeof coworkReservationDetailsSchema.Type;

const openSpaceCoworkAdvertisedPriceDetailsSchema = Schema.Struct({
  kind: Schema.Literal(coworkReservationKind),
  entryTier: Schema.Literal("open-space"),
  coffee: normalizedOpenSpaceCoworkReservationProductSchema.fields.coffee,
  date: coworkReservationDetailsDateSchema,
});

const reservedDeskCoworkAdvertisedPriceDetailsSchema = Schema.Struct({
  kind: Schema.Literal(coworkReservationKind),
  entryTier: Schema.Literal("reserved-desk"),
  workstation: Schema.Boolean,
  date: coworkReservationDetailsDateSchema,
});

const basicCoworkAdvertisedPriceDetailsSchema = Schema.Struct({
  kind: Schema.Literal(coworkReservationKind),
  entryTier: normalizedBasicCoworkReservationProductSchema.fields.entryTier,
  coffee: normalizedBasicCoworkReservationProductSchema.fields.coffee,
  date: coworkReservationDetailsDateSchema,
});

const plusCoworkAdvertisedPriceDetailsSchema = Schema.Struct({
  kind: Schema.Literal(coworkReservationKind),
  entryTier: normalizedPlusCoworkReservationProductSchema.fields.entryTier,
  coffee: normalizedPlusCoworkReservationProductSchema.fields.coffee,
  date: coworkReservationDetailsDateSchema,
});

const profiCoworkAdvertisedPriceDetailsSchema = Schema.Struct({
  kind: Schema.Literal(coworkReservationKind),
  entryTier: normalizedProfiCoworkReservationProductSchema.fields.entryTier,
  coffee: normalizedProfiCoworkReservationProductSchema.fields.coffee,
  date: coworkReservationDetailsDateSchema,
});

const coworkAdvertisedPriceDetailsSchema = Schema.Union([
  openSpaceCoworkAdvertisedPriceDetailsSchema,
  reservedDeskCoworkAdvertisedPriceDetailsSchema,
  basicCoworkAdvertisedPriceDetailsSchema,
  plusCoworkAdvertisedPriceDetailsSchema,
  profiCoworkAdvertisedPriceDetailsSchema,
]).annotate({
  identifier: "CoworkAdvertisedPriceDetails",
  description: "Cowork reservation inputs that determine the advertised price.",
});

export type CoworkAdvertisedPriceDetails =
  typeof coworkAdvertisedPriceDetailsSchema.Type;

export const coworkAdvertisedPriceReservationSchema = Schema.Struct({
  kind: Schema.Literal(coworkReservationKind),
  details: coworkAdvertisedPriceDetailsSchema,
}).annotate({
  identifier: "CoworkAdvertisedPriceReservation",
  description:
    "Normalized cowork reservation inputs whose price is advertised.",
});

export type CoworkAdvertisedPriceReservation =
  typeof coworkAdvertisedPriceReservationSchema.Type;

export const coworkAdvertisedPriceReservationEquals = Schema.toEquivalence(
  coworkAdvertisedPriceReservationSchema
);

export const getCoworkAdvertisedPriceReservation = <
  const Reservation extends {
    readonly entryTier: WorkspaceCoworkProductTier;
    readonly coffee: boolean;
    readonly date: string;
    readonly monitorOption?: WorkspaceProductMonitorOption;
  },
>(
  reservation: Reservation
): CoworkAdvertisedPriceReservation => ({
  kind: coworkReservationKind,
  details: Match.value(reservation.entryTier).pipe(
    Match.when("open-space", () =>
      openSpaceCoworkAdvertisedPriceDetailsSchema.make({
        kind: coworkReservationKind,
        entryTier: "open-space",
        coffee: reservation.coffee,
        date: reservation.date,
      })
    ),
    Match.when("reserved-desk", () =>
      reservedDeskCoworkAdvertisedPriceDetailsSchema.make({
        kind: coworkReservationKind,
        entryTier: "reserved-desk",
        workstation: reservation.monitorOption !== undefined,
        date: reservation.date,
      })
    ),
    Match.when("basic", () =>
      basicCoworkAdvertisedPriceDetailsSchema.make({
        kind: coworkReservationKind,
        entryTier: "basic",
        coffee: reservation.coffee,
        date: reservation.date,
      })
    ),
    Match.when("plus", () =>
      plusCoworkAdvertisedPriceDetailsSchema.make({
        kind: coworkReservationKind,
        entryTier: "plus",
        coffee: true,
        date: reservation.date,
      })
    ),
    Match.when("profi", () =>
      profiCoworkAdvertisedPriceDetailsSchema.make({
        kind: coworkReservationKind,
        entryTier: "profi",
        coffee: true,
        date: reservation.date,
      })
    ),
    Match.exhaustive
  ),
});

export const getCoworkReservationDetails = (
  reservation: NormalizedCoworkReservationOrder
): CoworkReservationDetails =>
  Match.value(reservation).pipe(
    Match.discriminatorsExhaustive("entryTier")({
      "open-space": (openSpaceReservation) =>
        openSpaceCoworkReservationDetailsSchema.make({
          kind: coworkReservationKind,
          entryTier: openSpaceReservation.entryTier,
          date: openSpaceReservation.date,
          coffee: openSpaceReservation.coffee,
          ...(openSpaceReservation.stay && {
            stay: openSpaceReservation.stay,
          }),
        }),
      "reserved-desk": (reservedDeskReservation) =>
        reservedDeskCoworkReservationDetailsSchema.make({
          kind: coworkReservationKind,
          entryTier: reservedDeskReservation.entryTier,
          date: reservedDeskReservation.date,
          coffee: true,
          monitorOption: reservedDeskReservation.monitorOption,
          ...(reservedDeskReservation.stay && {
            stay: reservedDeskReservation.stay,
          }),
        }),
      basic: (basicReservation) =>
        basicCoworkReservationDetailsSchema.make({
          kind: coworkReservationKind,
          entryTier: basicReservation.entryTier,
          date: basicReservation.date,
          coffee: basicReservation.coffee,
        }),
      plus: (plusReservation) =>
        plusCoworkReservationDetailsSchema.make({
          kind: coworkReservationKind,
          entryTier: plusReservation.entryTier,
          date: plusReservation.date,
          coffee: true,
        }),
      profi: (profiReservation) =>
        profiCoworkReservationDetailsSchema.make({
          kind: coworkReservationKind,
          entryTier: profiReservation.entryTier,
          date: profiReservation.date,
          coffee: true,
          monitorOption: profiReservation.monitorOption,
        }),
    })
  );
