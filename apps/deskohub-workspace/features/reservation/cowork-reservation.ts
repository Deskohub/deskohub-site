import {
  Effect,
  Match,
  Schema,
  type SchemaAST,
  SchemaGetter,
  SchemaIssue,
} from "effect";
import {
  isWorkspaceCoworkCurrentProductTier,
  type WorkspaceProductMonitorOption,
} from "@/features/checkout/product-catalog";
import { m } from "@/features/i18n";
import {
  coworkReservationProductInputSchema,
  getAllowedMonitorOptionsForCoworkTier,
  getCoworkReservationProductIssues,
  normalizeCoworkReservationProduct,
  type WorkspaceCoworkProductTier,
} from "@/features/reservation/cowork-reservation-product";
import {
  type CoworkStay,
  coworkStaySchema,
  overnightCoworkStayTier,
} from "@/features/reservation/cowork-stay";
import { isOpenSpaceDayCutoffReached } from "@/features/reservation/open-space-hours";
import {
  defaultReservationBillingSelection,
  reservationBillingSelectionInputSchema,
} from "@/features/reservation/reservation-billing";
import { reservationCustomerSchema } from "@/features/reservation/reservation-contact";
import { isTodayOrFutureWorkspaceDate } from "@/features/reservation/reservation-date";
import { coworkReservationKind } from "@/features/reservation/reservation-kind";
import {
  type WorkspaceOpeningHours,
  workspaceSiteConstants,
} from "@/shared/utils/site-constants";
import {
  instantStringSchema,
  isPlainDateString,
  localDateTimeSchema,
  plainDateStringSchema,
} from "@/shared/utils/temporal";

const _decodeLocalDateTime = Schema.decodeUnknownSync(localDateTimeSchema);
const decodePlainDate = Schema.decodeUnknownSync(plainDateStringSchema);
const _decodeInstant = Schema.decodeSync(instantStringSchema);
const openingHours: WorkspaceOpeningHours = workspaceSiteConstants.openingHours;

export {
  getCoworkReservationInterval,
  getCoworkReservationIntervalInput,
} from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";

const dateSchema = Schema.String.check(
  isPlainDateString({
    message: m.reservationValidationDateRequired(),
  }),
  Schema.makeFilter(isTodayOrFutureWorkspaceDate, {
    message: m.reservationValidationDatePast(),
  })
);

/**
 * Same-day cutoff for Open Space: submission and final new payment
 * initiation fail at the configured closing time on the reserved Prague date.
 */
export const isCoworkOpenSpaceDayCutoffReached = (input: {
  readonly entryTier: WorkspaceCoworkProductTier;
  readonly date: string;
  readonly now?: Temporal.Instant;
}) =>
  input.entryTier === "open-space" &&
  isOpenSpaceDayCutoffReached(input.date, input.now);

const getCoworkReservationDateIssues = (data: {
  readonly entryTier: WorkspaceCoworkProductTier;
  readonly date: string;
}): readonly Schema.FilterIssue[] => {
  const until = openingHours.openSpaceUsableUntil;
  return until != null && isCoworkOpenSpaceDayCutoffReached(data)
    ? [
        {
          path: ["date"],
          issue: m.reservationValidationOpenSpaceDayEnded({ until }),
        },
      ]
    : [];
};

const coworkReservationOrderBaseSchema = (defaultPhoneRegion: string) =>
  Schema.Struct({
    ...reservationCustomerSchema(defaultPhoneRegion).fields,
    billing: reservationBillingSelectionInputSchema,
    ...coworkReservationProductInputSchema.fields,
    date: dateSchema,
    stay: Schema.optional(coworkStaySchema),
  });

const coworkReservationOrderInputSchema = (defaultPhoneRegion: string) =>
  Schema.Struct({
    kind: Schema.Literal(coworkReservationKind),
    ...coworkReservationOrderBaseSchema(defaultPhoneRegion).fields,
  });

const coworkReservationFormInputSchema = (defaultPhoneRegion: string) =>
  coworkReservationOrderBaseSchema(defaultPhoneRegion).mapFields((fields) => ({
    ...fields,
    marketingConsent: Schema.Boolean,
  }));

export type CoworkReservationOrderInput = ReturnType<
  typeof coworkReservationOrderInputSchema
>["Type"];
export type CoworkReservationFormInput = ReturnType<
  typeof coworkReservationFormInputSchema
>["Type"];

import {
  normalizedBasicCoworkReservationOrderSchema,
  normalizedCoworkReservationOrderSchema,
  normalizedOpenSpaceCoworkReservationOrderSchema,
  normalizedPlusCoworkReservationOrderSchema,
  normalizedProfiCoworkReservationOrderSchema,
  normalizedReservedDeskCoworkReservationOrderSchema,
} from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";

export {
  normalizedBasicCoworkReservationOrderSchema,
  normalizedCoworkReservationOrderSchema,
  normalizedOpenSpaceCoworkReservationOrderSchema,
  normalizedReservedDeskCoworkReservationOrderSchema,
} from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";

const normalizedCoworkReservationFormSchema = Schema.Union([
  Schema.Struct({
    ...normalizedOpenSpaceCoworkReservationOrderSchema.fields,
    marketingConsent: Schema.Boolean,
  }),
  Schema.Struct({
    ...normalizedReservedDeskCoworkReservationOrderSchema.fields,
    marketingConsent: Schema.Boolean,
  }),
  Schema.Struct({
    ...normalizedBasicCoworkReservationOrderSchema.fields,
    marketingConsent: Schema.Boolean,
  }),
  Schema.Struct({
    ...normalizedPlusCoworkReservationOrderSchema.fields,
    marketingConsent: Schema.Boolean,
  }),
  Schema.Struct({
    ...normalizedProfiCoworkReservationOrderSchema.fields,
    marketingConsent: Schema.Boolean,
  }),
]);

// Public issuance only ever produces the current offers; the full form union
// above stays decodable for historical truth.
const normalizedCurrentCoworkReservationFormSchema = Schema.Union([
  Schema.Struct({
    ...normalizedOpenSpaceCoworkReservationOrderSchema.fields,
    marketingConsent: Schema.Boolean,
  }),
  Schema.Struct({
    ...normalizedReservedDeskCoworkReservationOrderSchema.fields,
    marketingConsent: Schema.Boolean,
  }),
]);

export type NormalizedCoworkReservationOrder =
  typeof normalizedCoworkReservationOrderSchema.Type;
export type NormalizedCoworkReservationForm =
  typeof normalizedCoworkReservationFormSchema.Type;
export type NormalizedCurrentCoworkReservationForm =
  typeof normalizedCurrentCoworkReservationFormSchema.Type;

export {
  type CoworkReservationDetails,
  coworkAdvertisedPriceReservationSchema,
  coworkReservationDetailsSchema,
  getCoworkAdvertisedPriceReservation,
  getCoworkReservationDetails,
} from "@deskohub/workspace-domain/features/reservation/cowork-reservation-pricing";

export type CoworkCheckoutAttemptDetails = {
  readonly kind: NormalizedCoworkReservationOrder["kind"];
  readonly date: NormalizedCoworkReservationOrder["date"];
  readonly entryTier: NormalizedCoworkReservationOrder["entryTier"];
  readonly coffee: boolean;
  readonly monitorOption: WorkspaceProductMonitorOption | null;
};

export const getCoworkCheckoutAttemptDetails = (
  reservation: NormalizedCoworkReservationOrder
): CoworkCheckoutAttemptDetails => ({
  kind: reservation.kind,
  date: reservation.date,
  entryTier: reservation.entryTier,
  coffee: reservation.coffee,
  monitorOption: reservation.monitorOption ?? null,
});

const getCoworkReservationStayIssues = (data: {
  readonly entryTier: WorkspaceCoworkProductTier;
  readonly stay?: CoworkStay | undefined;
}): readonly Schema.FilterIssue[] =>
  data.stay === "overnight" && data.entryTier !== overnightCoworkStayTier
    ? [
        {
          path: ["stay"],
          issue: "Only a Reserved Desk offers an overnight stay.",
        },
      ]
    : [];

const getCoworkReservationIssues = (
  data: CoworkReservationOrderInput | CoworkReservationFormInput
): readonly Schema.FilterIssue[] => [
  ...getCoworkReservationProductIssues(data),
  ...getCoworkReservationDateIssues(data),
  ...getCoworkReservationStayIssues(data),
];

type NormalizedCoworkReservationBase = Omit<
  CoworkReservationOrderInput,
  "kind" | "entryTier" | "date" | "coffee" | "monitorOption" | "stay"
>;

const normalizeCoworkReservationOrder = (
  data: CoworkReservationOrderInput | CoworkReservationFormInput
): NormalizedCoworkReservationOrder => {
  const base: NormalizedCoworkReservationBase = {
    name: data.name,
    email: data.email,
    phone: data.phone,
    billing: data.billing ?? defaultReservationBillingSelection,
  };
  const product = normalizeCoworkReservationProduct(data);
  const date = decodePlainDate(data.date);

  return Match.value(product).pipe(
    Match.discriminatorsExhaustive("entryTier")({
      "open-space": (openSpaceProduct) =>
        normalizedOpenSpaceCoworkReservationOrderSchema.make({
          kind: coworkReservationKind,
          ...base,
          ...openSpaceProduct,
          date,
        }),
      "reserved-desk": (reservedDeskProduct) =>
        normalizedReservedDeskCoworkReservationOrderSchema.make({
          kind: coworkReservationKind,
          ...base,
          ...reservedDeskProduct,
          date,
          ...(data.stay === "overnight" && { stay: "overnight" }),
        }),
      basic: (basicProduct) =>
        normalizedBasicCoworkReservationOrderSchema.make({
          kind: coworkReservationKind,
          ...base,
          ...basicProduct,
          date,
        }),
      plus: (plusProduct) =>
        normalizedPlusCoworkReservationOrderSchema.make({
          kind: coworkReservationKind,
          ...base,
          ...plusProduct,
          date,
        }),
      profi: (profiProduct) =>
        normalizedProfiCoworkReservationOrderSchema.make({
          kind: coworkReservationKind,
          ...base,
          ...profiProduct,
          date,
        }),
    })
  );
};

/** A cowork order a customer submits, phone read in `defaultPhoneRegion`. */
export const coworkReservationOrderSchema = (defaultPhoneRegion: string) => {
  const inputSchema = coworkReservationOrderInputSchema(defaultPhoneRegion);
  return inputSchema.check(Schema.makeFilter(getCoworkReservationIssues)).pipe(
    Schema.decodeTo(normalizedCoworkReservationOrderSchema, {
      decode: SchemaGetter.transform(normalizeCoworkReservationOrder),
      encode: SchemaGetter.transform(Schema.decodeUnknownSync(inputSchema)),
    })
  );
};

// Public order issuance only produces the current offers.
const normalizedCurrentCoworkReservationOrderSchema = Schema.Union([
  normalizedOpenSpaceCoworkReservationOrderSchema,
  normalizedReservedDeskCoworkReservationOrderSchema,
]);

export type NormalizedCurrentCoworkReservationOrder =
  typeof normalizedCurrentCoworkReservationOrderSchema.Type;

const isNormalizedCurrentCoworkReservationOrder = Schema.is(
  normalizedCurrentCoworkReservationOrderSchema
);

const isNormalizedCurrentCoworkReservationForm = Schema.is(
  normalizedCurrentCoworkReservationFormSchema
);

/** Public issuance refuses a historical tier, which only stays decodable. */
const currentOfferIssue = (
  input: CoworkReservationOrderInput | CoworkReservationFormInput,
  options: SchemaAST.ParseOptions
) =>
  new SchemaIssue.InvalidValue(
    { message: "Only a current cowork offer can be issued." },
    input,
    options
  );

/**
 * A cowork order for a current offer a customer submits, phone read in
 * `defaultPhoneRegion`.
 */
export const coworkCurrentReservationOrderSchema = (
  defaultPhoneRegion: string
) => {
  const inputSchema = coworkReservationOrderInputSchema(defaultPhoneRegion);
  return inputSchema.check(Schema.makeFilter(getCoworkReservationIssues)).pipe(
    Schema.decodeTo(normalizedCurrentCoworkReservationOrderSchema, {
      decode: SchemaGetter.transformEffect(
        (data: CoworkReservationOrderInput, options) => {
          const order = normalizeCoworkReservationOrder(data);
          return isNormalizedCurrentCoworkReservationOrder(order)
            ? Effect.succeed(order)
            : Effect.fail(currentOfferIssue(data, options));
        }
      ),
      encode: SchemaGetter.transform(Schema.decodeUnknownSync(inputSchema)),
    })
  );
};

const normalizeCoworkReservationForm = (
  data: CoworkReservationFormInput,
  options: SchemaAST.ParseOptions
): Effect.Effect<NormalizedCurrentCoworkReservationForm, SchemaIssue.Issue> => {
  const form = {
    ...normalizeCoworkReservationOrder(data),
    marketingConsent: data.marketingConsent,
  };
  return isNormalizedCurrentCoworkReservationForm(form)
    ? Effect.succeed(form)
    : Effect.fail(currentOfferIssue(data, options));
};

export const getCoworkReservationOrder = (
  form: NormalizedCoworkReservationForm | NormalizedCurrentCoworkReservationForm
): NormalizedCoworkReservationOrder =>
  Match.value(form).pipe(
    Match.discriminatorsExhaustive("entryTier")({
      "open-space": ({ marketingConsent: _, ...reservation }) =>
        normalizedOpenSpaceCoworkReservationOrderSchema.make(reservation),
      "reserved-desk": ({ marketingConsent: _, ...reservation }) =>
        normalizedReservedDeskCoworkReservationOrderSchema.make(reservation),
      basic: ({ marketingConsent: _, ...reservation }) =>
        normalizedBasicCoworkReservationOrderSchema.make(reservation),
      plus: ({ marketingConsent: _, ...reservation }) =>
        normalizedPlusCoworkReservationOrderSchema.make(reservation),
      profi: ({ marketingConsent: _, ...reservation }) =>
        normalizedProfiCoworkReservationOrderSchema.make(reservation),
    })
  );

export const getCoworkCurrentReservationOrder = (
  form: NormalizedCurrentCoworkReservationForm
): NormalizedCurrentCoworkReservationOrder =>
  Match.value(form).pipe(
    Match.discriminatorsExhaustive("entryTier")({
      "open-space": ({ marketingConsent: _, ...reservation }) =>
        normalizedOpenSpaceCoworkReservationOrderSchema.make(reservation),
      "reserved-desk": ({ marketingConsent: _, ...reservation }) =>
        normalizedReservedDeskCoworkReservationOrderSchema.make(reservation),
    })
  );

/** The cowork reservation form, phone read in `defaultPhoneRegion`. */
export const coworkReservationSchema = (defaultPhoneRegion: string) =>
  coworkReservationFormInputSchema(defaultPhoneRegion)
    .check(Schema.makeFilter(getCoworkReservationIssues))
    .pipe(
      Schema.decodeTo(normalizedCurrentCoworkReservationFormSchema, {
        decode: SchemaGetter.transformEffect(normalizeCoworkReservationForm),
        encode: SchemaGetter.transform(
          (reservation): CoworkReservationFormInput => ({
            ...reservation,
            billing: reservation.billing ?? defaultReservationBillingSelection,
          })
        ),
      })
    );

export type CoworkReservationInput = ReturnType<
  typeof coworkReservationSchema
>["Encoded"];
export type CoworkReservationData = ReturnType<
  typeof coworkReservationSchema
>["Type"];

export const coworkReservationDefaultValues: CoworkReservationInput = {
  entryTier: "open-space",
  date: "",
  coffee: false,
  monitorOption: undefined,
  name: "",
  email: "",
  phone: "",
  billing: defaultReservationBillingSelection,
  marketingConsent: false,
};

/** The form values a signed cowork restoration opens with. */
export const getCoworkReservationDefaultValues = (
  reservation: NormalizedCoworkReservationOrder
): CoworkReservationInput => {
  if (!isWorkspaceCoworkCurrentProductTier(reservation.entryTier)) {
    throw new Error(
      "Historical cowork tiers cannot be restored into the reservation form.",
      { cause: reservation.entryTier }
    );
  }

  return {
    entryTier: reservation.entryTier,
    date: reservation.date,
    coffee: reservation.coffee,
    name: reservation.name,
    email: reservation.email,
    phone: reservation.phone,
    billing: reservation.billing,
    ...(reservation.monitorOption !== undefined && {
      monitorOption: reservation.monitorOption,
    }),
    marketingConsent: false,
  };
};
export type { WorkspaceCoworkProductTier };
export { getAllowedMonitorOptionsForCoworkTier };
