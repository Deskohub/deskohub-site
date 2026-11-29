import { Match, Schema } from "effect";
import {
  type WorkspaceCoworkCurrentTier,
  type WorkspaceCoworkHistoricalTier,
  type WorkspaceCoworkProductTier,
  type WorkspaceProductMonitorOption,
  workspaceCoworkCurrentTiers,
  workspaceCoworkTiers,
  workspaceProductMonitorOptions,
} from "../checkout/product-catalog";
import {
  coworkReservationKind,
  type WorkspaceReservationKind,
} from "./reservation-kind";

export const workspaceCoworkProductIdentitySchema = Schema.Struct({
  kind: Schema.Literal(coworkReservationKind),
  tier: Schema.Literals(workspaceCoworkTiers),
});

/**
 * A discount target for cowork. Without a tier it covers every cowork tier;
 * with one it covers only that saleable tier.
 */
export const workspaceCoworkProductTargetSchema = Schema.Struct({
  kind: workspaceCoworkProductIdentitySchema.fields.kind,
  tier: Schema.optional(Schema.Literals(workspaceCoworkCurrentTiers)),
});

export type WorkspaceCoworkAvailabilityTarget = {
  readonly kind: typeof coworkReservationKind;
  readonly entryTier: WorkspaceCoworkProductTier;
  readonly monitorOption?: WorkspaceProductMonitorOption;
};

export const normalizedOpenSpaceCoworkReservationProductSchema = Schema.Struct({
  entryTier: Schema.Literal("open-space" satisfies WorkspaceCoworkCurrentTier),
  coffee: Schema.Boolean,
  monitorOption: Schema.optional(Schema.Never),
});

export const normalizedReservedDeskCoworkReservationProductSchema =
  Schema.Struct({
    entryTier: Schema.Literal(
      "reserved-desk" satisfies WorkspaceCoworkCurrentTier
    ),
    coffee: Schema.Literal(true),
    monitorOption: Schema.optional(
      Schema.Literals(workspaceProductMonitorOptions)
    ),
  });

export const normalizedBasicCoworkReservationProductSchema = Schema.Struct({
  entryTier: Schema.Literal("basic" satisfies WorkspaceCoworkHistoricalTier),
  coffee: Schema.Boolean,
  monitorOption: Schema.optional(Schema.Never),
});

export const normalizedPlusCoworkReservationProductSchema = Schema.Struct({
  entryTier: Schema.Literal("plus" satisfies WorkspaceCoworkHistoricalTier),
  coffee: Schema.Literal(true),
  monitorOption: Schema.optional(Schema.Never),
});

export const normalizedProfiCoworkReservationProductSchema = Schema.Struct({
  entryTier: Schema.Literal("profi" satisfies WorkspaceCoworkHistoricalTier),
  coffee: Schema.Literal(true),
  monitorOption: Schema.Literals(workspaceProductMonitorOptions),
});

export const normalizedCoworkReservationProductSchema = Schema.Union([
  normalizedOpenSpaceCoworkReservationProductSchema,
  normalizedReservedDeskCoworkReservationProductSchema,
  normalizedBasicCoworkReservationProductSchema,
  normalizedPlusCoworkReservationProductSchema,
  normalizedProfiCoworkReservationProductSchema,
]).annotate({
  identifier: "NormalizedCoworkReservationProduct",
  description:
    "Canonical cowork product selection after tier-specific normalization.",
});

export const storedOpenSpaceCoworkReservationDetailsSchema = Schema.Struct({
  kind: workspaceCoworkProductIdentitySchema.fields.kind,
  ...normalizedOpenSpaceCoworkReservationProductSchema.fields,
});

export const storedReservedDeskCoworkReservationDetailsSchema = Schema.Struct({
  kind: workspaceCoworkProductIdentitySchema.fields.kind,
  ...normalizedReservedDeskCoworkReservationProductSchema.fields,
});

export const storedBasicCoworkReservationDetailsSchema = Schema.Struct({
  kind: workspaceCoworkProductIdentitySchema.fields.kind,
  ...normalizedBasicCoworkReservationProductSchema.fields,
});

export const storedPlusCoworkReservationDetailsSchema = Schema.Struct({
  kind: workspaceCoworkProductIdentitySchema.fields.kind,
  ...normalizedPlusCoworkReservationProductSchema.fields,
});

export const storedProfiCoworkReservationDetailsSchema = Schema.Struct({
  kind: workspaceCoworkProductIdentitySchema.fields.kind,
  ...normalizedProfiCoworkReservationProductSchema.fields,
});

export const storedCoworkReservationDetailsSchema = Schema.Union([
  storedOpenSpaceCoworkReservationDetailsSchema,
  storedReservedDeskCoworkReservationDetailsSchema,
  storedBasicCoworkReservationDetailsSchema,
  storedPlusCoworkReservationDetailsSchema,
  storedProfiCoworkReservationDetailsSchema,
]).annotate({
  identifier: "StoredCoworkReservationDetails",
  description: "App-owned cowork product intent persisted with a reservation.",
});

export type StoredCoworkReservationDetails =
  typeof storedCoworkReservationDetailsSchema.Type;

type CoworkProductFields = {
  readonly productTier: WorkspaceCoworkProductTier | null;
  readonly productCoffee: boolean;
  readonly productMonitorOption: WorkspaceProductMonitorOption | null;
};

type ReservationWithCoworkProductDetails = {
  readonly reservationDetails:
    | StoredCoworkReservationDetails
    | {
        readonly kind: Exclude<
          WorkspaceReservationKind,
          typeof coworkReservationKind
        >;
      };
};

const getCoworkReservationProductFields = (
  details: StoredCoworkReservationDetails
): CoworkProductFields =>
  Match.value(details).pipe(
    Match.discriminatorsExhaustive("entryTier")({
      "open-space": (openSpaceDetails) => ({
        productTier: openSpaceDetails.entryTier,
        productCoffee: openSpaceDetails.coffee,
        productMonitorOption: null,
      }),
      "reserved-desk": (reservedDeskDetails) => ({
        productTier: reservedDeskDetails.entryTier,
        productCoffee: reservedDeskDetails.coffee,
        productMonitorOption: reservedDeskDetails.monitorOption ?? null,
      }),
      basic: (basicDetails) => ({
        productTier: basicDetails.entryTier,
        productCoffee: basicDetails.coffee,
        productMonitorOption: null,
      }),
      plus: (plusDetails) => ({
        productTier: plusDetails.entryTier,
        productCoffee: plusDetails.coffee,
        productMonitorOption: null,
      }),
      profi: (profiDetails) => ({
        productTier: profiDetails.entryTier,
        productCoffee: profiDetails.coffee,
        productMonitorOption: profiDetails.monitorOption,
      }),
    })
  );

export const withCoworkProductFields = <
  const Reservation extends ReservationWithCoworkProductDetails,
>(
  reservation: Reservation
): Reservation & CoworkProductFields => ({
  ...reservation,
  ...Match.value(reservation.reservationDetails).pipe(
    Match.when(
      { kind: coworkReservationKind },
      getCoworkReservationProductFields
    ),
    Match.orElse(() => ({
      productTier: null,
      productCoffee: false,
      productMonitorOption: null,
    }))
  ),
});

type WorkspaceCoworkProductIdentity =
  typeof workspaceCoworkProductIdentitySchema.Type;

export const workspaceCoworkProductKeySchema = Schema.TemplateLiteral([
  workspaceCoworkProductIdentitySchema.fields.kind,
  ":",
  workspaceCoworkProductIdentitySchema.fields.tier,
]);

export type WorkspaceCoworkProductKey =
  typeof workspaceCoworkProductKeySchema.Type;

export const getWorkspaceCoworkProductKey = ({
  kind,
  tier,
}: WorkspaceCoworkProductIdentity): WorkspaceCoworkProductKey =>
  `${kind}:${tier}`;

export const getStoredCoworkReservationDetails = (
  product: typeof normalizedCoworkReservationProductSchema.Type
): StoredCoworkReservationDetails =>
  Match.value(product).pipe(
    Match.discriminatorsExhaustive("entryTier")({
      "open-space": (openSpaceProduct) =>
        storedOpenSpaceCoworkReservationDetailsSchema.make({
          kind: coworkReservationKind,
          entryTier: openSpaceProduct.entryTier,
          coffee: openSpaceProduct.coffee,
        }),
      "reserved-desk": (reservedDeskProduct) =>
        storedReservedDeskCoworkReservationDetailsSchema.make({
          kind: coworkReservationKind,
          entryTier: reservedDeskProduct.entryTier,
          coffee: true,
          monitorOption: reservedDeskProduct.monitorOption,
        }),
      basic: (basicProduct) =>
        storedBasicCoworkReservationDetailsSchema.make({
          kind: coworkReservationKind,
          entryTier: basicProduct.entryTier,
          coffee: basicProduct.coffee,
        }),
      plus: (plusProduct) =>
        storedPlusCoworkReservationDetailsSchema.make({
          kind: coworkReservationKind,
          entryTier: plusProduct.entryTier,
          coffee: plusProduct.coffee,
        }),
      profi: (profiProduct) =>
        storedProfiCoworkReservationDetailsSchema.make({
          kind: coworkReservationKind,
          entryTier: profiProduct.entryTier,
          coffee: profiProduct.coffee,
          monitorOption: profiProduct.monitorOption,
        }),
    })
  );
