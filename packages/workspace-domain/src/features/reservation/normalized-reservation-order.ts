import { Effect, Predicate, Schema, SchemaGetter } from "effect";
import {
  instantStringSchema,
  plainDateStringSchema,
} from "../../shared/utils/temporal";
import { makeBillingIdentitySchemas } from "../accounting/billing-identity-schema";
import { makeReservationBillingSelectionSchema } from "../accounting/reservation-billing-selection-schema";
import {
  normalizedBasicCoworkReservationProductSchema,
  normalizedOpenSpaceCoworkReservationProductSchema,
  normalizedPlusCoworkReservationProductSchema,
  normalizedProfiCoworkReservationProductSchema,
  normalizedReservedDeskCoworkReservationProductSchema,
} from "./cowork-reservation-product";
import { meetingRoomReservationDurationSchema } from "./meeting-room-reservation-duration";
import { workspaceOfficeProductIdentitySchema } from "./office-reservation";
import {
  makeNormalizedReservationContactSchema,
  makeReservationContactSchemas,
} from "./reservation-contact";
import {
  coworkReservationKind,
  meetingRoomReservationKind,
  officeReservationKind,
} from "./reservation-kind";
import { tableReservationDetailsSchema } from "./table-reservation-product";

const contact = makeNormalizedReservationContactSchema(
  makeReservationContactSchemas()
);

const billing = makeReservationBillingSelectionSchema(
  makeBillingIdentitySchemas()
);

const normalizedBilling = Schema.toType(billing).pipe(
  Schema.withDecodingDefaultKey(
    Effect.succeed({ purpose: "personal", invoice: "none" } as const)
  ),
  Schema.withConstructorDefault(
    Effect.succeed({ purpose: "personal", invoice: "none" } as const)
  )
);

/**
 * Decode a reservation payload while dropping the retired customer-message
 * key so legacy signed Pay state remains restorable.
 */
export const droppingRetiredReservationCustomerMessage = <A, RD, RE>(
  schema: Schema.Codec<A, unknown, RD, RE>
): Schema.Codec<A, unknown, RD, RE> =>
  Schema.Unknown.pipe(
    Schema.decodeTo(schema, {
      decode: SchemaGetter.transform((input) => {
        if (Predicate.isObject(input) && !Array.isArray(input)) {
          const rest = { ...input };
          Reflect.deleteProperty(rest, "message");
          return rest;
        }
        return input;
      }),
      encode: SchemaGetter.transform((value) => value),
    })
  );

export const normalizedOpenSpaceCoworkReservationOrderSchema = Schema.Struct({
  kind: Schema.Literal(coworkReservationKind),
  ...contact.fields,
  billing: normalizedBilling,
  ...normalizedOpenSpaceCoworkReservationProductSchema.fields,
  date: plainDateStringSchema,
  /** Present only for an overnight stay; absence is a day stay. */
  stay: Schema.optionalKey(Schema.Literal("overnight")),
});

export const normalizedReservedDeskCoworkReservationOrderSchema = Schema.Struct(
  {
    kind: Schema.Literal(coworkReservationKind),
    ...contact.fields,
    billing: normalizedBilling,
    ...normalizedReservedDeskCoworkReservationProductSchema.fields,
    date: plainDateStringSchema,
    /** Present only for an overnight stay; absence is a day stay. */
    stay: Schema.optionalKey(Schema.Literal("overnight")),
  }
);

export const normalizedBasicCoworkReservationOrderSchema = Schema.Struct({
  kind: Schema.Literal(coworkReservationKind),
  ...contact.fields,
  billing: normalizedBilling,
  ...normalizedBasicCoworkReservationProductSchema.fields,
  date: plainDateStringSchema,
});

export const normalizedPlusCoworkReservationOrderSchema = Schema.Struct({
  kind: Schema.Literal(coworkReservationKind),
  ...contact.fields,
  billing: normalizedBilling,
  ...normalizedPlusCoworkReservationProductSchema.fields,
  date: plainDateStringSchema,
});

export const normalizedProfiCoworkReservationOrderSchema = Schema.Struct({
  kind: Schema.Literal(coworkReservationKind),
  ...contact.fields,
  billing: normalizedBilling,
  ...normalizedProfiCoworkReservationProductSchema.fields,
  date: plainDateStringSchema,
});

export const normalizedCoworkReservationOrderSchema =
  droppingRetiredReservationCustomerMessage(
    Schema.Union([
      normalizedOpenSpaceCoworkReservationOrderSchema,
      normalizedReservedDeskCoworkReservationOrderSchema,
      normalizedBasicCoworkReservationOrderSchema,
      normalizedPlusCoworkReservationOrderSchema,
      normalizedProfiCoworkReservationOrderSchema,
    ])
  );

export const normalizedMeetingRoomReservationOrderSchema =
  droppingRetiredReservationCustomerMessage(
    Schema.Struct({
      kind: Schema.Literal(meetingRoomReservationKind),
      ...contact.fields,
      billing: normalizedBilling,
      duration: meetingRoomReservationDurationSchema,
      reservationDate: plainDateStringSchema,
      startsAt: instantStringSchema,
      endsAt: instantStringSchema,
      earlySetup: Schema.optionalKey(Schema.Boolean),
    })
  );

export const normalizedOfficeReservationOrderSchema =
  droppingRetiredReservationCustomerMessage(
    Schema.Struct({
      kind: Schema.Literal(officeReservationKind),
      ...contact.fields,
      billing: normalizedBilling,
      startsOn: plainDateStringSchema,
      endsOn: plainDateStringSchema,
      seats: workspaceOfficeProductIdentitySchema.fields.seats,
    })
  );

export const normalizedTableReservationOrderSchema = Schema.Struct({
  ...tableReservationDetailsSchema.fields,
  ...contact.fields,
  billing: normalizedBilling,
});

export type NormalizedCoworkReservationOrder =
  typeof normalizedCoworkReservationOrderSchema.Type;

export type NormalizedMeetingRoomReservationOrder =
  typeof normalizedMeetingRoomReservationOrderSchema.Type;

export type NormalizedOfficeReservationOrder =
  typeof normalizedOfficeReservationOrderSchema.Type;

export type NormalizedTableReservationOrder =
  typeof normalizedTableReservationOrderSchema.Type;

export type NormalizedReservationOrder =
  | NormalizedCoworkReservationOrder
  | NormalizedMeetingRoomReservationOrder
  | NormalizedOfficeReservationOrder
  | NormalizedTableReservationOrder;
