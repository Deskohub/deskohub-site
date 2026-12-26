import { Schema } from "effect";
import { moneyCodec } from "../../shared/money/money";
import { instantFromIsoStringSchema } from "../../shared/utils/temporal";
import {
  orderFulfillmentStates,
  reservationPaymentStates,
} from "../order/order";
import {
  storedBasicCoworkReservationDetailsSchema,
  storedOpenSpaceCoworkReservationDetailsSchema,
  storedPlusCoworkReservationDetailsSchema,
  storedProfiCoworkReservationDetailsSchema,
  storedReservedDeskCoworkReservationDetailsSchema,
} from "../reservation/cowork-reservation-product";
import { storedMeetingRoomReservationDetailsSchema } from "../reservation/meeting-room-reservation";
import { storedOfficeReservationDetailsSchema } from "../reservation/office-reservation";
import {
  storedWorkspaceReservationDetailsSchema,
  workspaceReservationIdSchema,
} from "../reservation/persistence-contracts";
import { storedTableReservationDetailsSchema } from "../reservation/table-reservation-product";
import { InviteeEmail } from "../reservation-invitees/invitee-email";
import { reservationInviteeIdSchema } from "../reservation-invitees/reservation-invitee";
import { checkoutReservationStatusKinds } from "./checkout-status-kind";

const returnOutcome = Schema.Literals(["success", "cancelled", "unknown"]);

const opaqueId = <const Brand extends string>(
  brand: Parameters<typeof Schema.brand<Brand>>[0]
) => Schema.String.pipe(Schema.brand<Brand>(brand));

/** A Dotypos table as the seating map draws it, with the provider's ids. */
const tableSchema = Schema.Struct({
  id: opaqueId("DotyposTableId"),
  _branchId: Schema.optionalKey(opaqueId("DotyposBranchId")),
  _cloudId: opaqueId("DotyposCloudId"),
  _sellerId: Schema.optionalKey(Schema.NullOr(opaqueId("DotyposSellerId"))),
  _tableGroupId: Schema.optionalKey(opaqueId("DotyposTableGroupId")),
  name: Schema.String,
  seats: Schema.optionalKey(Schema.String),
  display: Schema.optionalKey(Schema.Boolean),
  enabled: Schema.optionalKey(Schema.Boolean),
  locationName: Schema.optionalKey(Schema.String),
  positionX: Schema.optionalKey(Schema.String),
  positionY: Schema.optionalKey(Schema.String),
  rotation: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(
    Schema.Literals([
      "SQUARE",
      "SQUARE6",
      "CIRCLE2",
      "CIRCLE4",
      "DELIVERY",
      "CHAIR_SINGLE",
      "ROUND",
      "DOOR",
      "GENERIC",
      "CAR1",
      "CAR2",
    ])
  ),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  versionDate: Schema.optionalKey(Schema.String),
});

const placementFields = {
  table: Schema.optional(
    Schema.Struct({
      mode: Schema.Literals(["assigned", "shared"]),
      name: Schema.String,
    })
  ),
  tableMap: Schema.optional(
    Schema.Struct({
      assignedTableId: opaqueId("DotyposTableId"),
      roomName: Schema.optional(Schema.String),
      tables: Schema.Array(tableSchema),
    })
  ),
};

/** What Vercel reads a booked selection's reservation-page link from. */
export const bookedSelectionSourceSchema = Schema.Struct({
  details: storedWorkspaceReservationDetailsSchema,
  seats: Schema.optional(Schema.Number),
  reservedFrom: instantFromIsoStringSchema,
  reservedUntil: instantFromIsoStringSchema,
});

const reservationFields = {
  orderId: workspaceReservationIdSchema,
  returnOutcome,
  ...placementFields,
  status: Schema.Literals(checkoutReservationStatusKinds),
  paymentStatus: Schema.Literals(reservationPaymentStates),
  fulfillmentStatus: Schema.Literals(orderFulfillmentStates),
  supportContactPrefill: Schema.optional(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      email: Schema.optional(Schema.String),
      phone: Schema.optional(Schema.String),
    })
  ),
  retrySelectionSource: Schema.optional(bookedSelectionSourceSchema),
  /** The card was declined while the order can still settle by bank transfer. */
  cardDeclined: Schema.optional(Schema.Literal(true)),
  paymentPageReopenable: Schema.optional(Schema.Literal(true)),
  paymentRetryUnavailable: Schema.optional(Schema.Literal(true)),
  paymentUnfinishedAtBankStep: Schema.optional(Schema.Literal(true)),
  bookedSelectionSource: Schema.optional(bookedSelectionSourceSchema),
};

const summaryFields = {
  price: moneyCodec,
  reservedFrom: instantFromIsoStringSchema,
  reservedUntil: instantFromIsoStringSchema,
};

const summaryOf = <Fields extends Schema.Struct.Fields>(
  details: Schema.Struct<Fields>
) => Schema.Struct({ ...summaryFields, ...details.fields });

const peopleSchema = Schema.Struct({
  contactAttends: Schema.Boolean,
  resendable: Schema.Boolean,
  invitees: Schema.Array(
    Schema.Struct({
      id: reservationInviteeIdSchema,
      email: InviteeEmail,
      invitationSentAt: Schema.NullOr(instantFromIsoStringSchema),
      resendAvailableAt: Schema.optional(instantFromIsoStringSchema),
    })
  ),
});

/**
 * A reservation order's checkout status as the backend reads it, with booked
 * selections as their sources. Vercel adds the reservation-page links.
 */
export const checkoutStatusSnapshotSchema = Schema.Union([
  Schema.Struct({
    ...reservationFields,
    kind: Schema.Literal("cowork"),
    summary: Schema.optional(
      Schema.Union([
        summaryOf(storedOpenSpaceCoworkReservationDetailsSchema),
        summaryOf(storedReservedDeskCoworkReservationDetailsSchema),
        summaryOf(storedBasicCoworkReservationDetailsSchema),
        summaryOf(storedPlusCoworkReservationDetailsSchema),
        summaryOf(storedProfiCoworkReservationDetailsSchema),
      ])
    ),
  }),
  Schema.Struct({
    ...reservationFields,
    kind: Schema.Literal("meeting-room"),
    summary: Schema.optional(
      Schema.Struct({
        ...summaryOf(storedMeetingRoomReservationDetailsSchema).fields,
        setupFrom: Schema.optional(instantFromIsoStringSchema),
      })
    ),
  }),
  Schema.Struct({
    ...reservationFields,
    kind: Schema.Literal("office"),
    summary: Schema.optional(
      Schema.Struct({
        ...summaryOf(storedOfficeReservationDetailsSchema).fields,
        seats: Schema.Number,
      })
    ),
    people: Schema.optional(peopleSchema),
  }),
  Schema.Struct({
    ...reservationFields,
    kind: Schema.Literal("table"),
    summary: Schema.optional(summaryOf(storedTableReservationDetailsSchema)),
    people: Schema.optional(peopleSchema),
    inviteeAdditionEndsAt: Schema.optional(instantFromIsoStringSchema),
  }),
  Schema.Struct({
    orderId: workspaceReservationIdSchema,
    returnOutcome,
    status: Schema.Literal("not_found"),
    summary: Schema.optional(Schema.Undefined),
  }),
]).annotate({
  identifier: "CheckoutStatusSnapshot",
  description:
    "A reservation order's checkout status, with booked selections as their sources.",
});

export type CheckoutStatusSnapshot = typeof checkoutStatusSnapshotSchema.Type;
