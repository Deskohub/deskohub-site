import {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
} from "@deskohub/dotypos";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { makeBillingIdentitySchemas } from "@deskohub/workspace-domain/features/accounting/billing-identity-schema";
import { makeReservationBillingSelectionSchema } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection-schema";
import {
  coworkReservationQuoteSchema,
  meetingRoomReservationQuoteSchema,
  officeReservationQuoteSchema,
  tableReservationQuoteSchema,
} from "@deskohub/workspace-domain/features/checkout/reservation-quote-schema";
import { discountQuoteCodec } from "@deskohub/workspace-domain/features/discounts/contracts";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  entryPackProductSchema,
  unlimitedPassProductSchema,
} from "@deskohub/workspace-domain/features/passes/pass-offer";
import { makeOfficeReservationDetailsSchema } from "@deskohub/workspace-domain/features/reservation/office-reservation";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { tableReservationDetailsSchema } from "@deskohub/workspace-domain/features/reservation/table-reservation-product";
import { vatStatuses } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  instantStringSchema,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Schema } from "effect";

const billingIdentitySchemas = makeBillingIdentitySchemas();
const { companyRegistrationIdSchema, vatRegistrationIdSchema } =
  billingIdentitySchemas;
const reservationBillingSelectionSchema = makeReservationBillingSelectionSchema(
  billingIdentitySchemas
);
const officeReservationDetailsSchema = makeOfficeReservationDetailsSchema();

const accountingBuyerAddressSchema = Schema.Struct({
  line1: Schema.optionalKey(Schema.NonEmptyString),
  line2: Schema.optionalKey(Schema.NonEmptyString),
  city: Schema.optionalKey(Schema.NonEmptyString),
  postalCode: Schema.optionalKey(Schema.NonEmptyString),
  country: Schema.optionalKey(Schema.NonEmptyString),
});

const personalAccountingBuyerSchema = Schema.Struct({
  kind: Schema.Literal("person"),
  legalName: Schema.NonEmptyString,
  address: Schema.optionalKey(accountingBuyerAddressSchema),
});

const businessAccountingBuyerSchema = Schema.Struct({
  kind: Schema.Literal("business"),
  legalName: Schema.NonEmptyString,
  companyId: companyRegistrationIdSchema,
  vatId: Schema.optionalKey(vatRegistrationIdSchema),
  address: Schema.Struct({
    line1: Schema.NonEmptyString,
    line2: Schema.optionalKey(Schema.NonEmptyString),
    city: Schema.NonEmptyString,
    postalCode: Schema.NonEmptyString,
    country: Schema.NonEmptyString,
  }),
});

const accountingBuyerSchema = Schema.Union([
  personalAccountingBuyerSchema,
  businessAccountingBuyerSchema,
]);

export const accountingSupplierSchema = Schema.Struct({
  legalName: Schema.NonEmptyString,
  companyId: companyRegistrationIdSchema,
  vatStatus: Schema.Literals(vatStatuses),
  address: Schema.Struct({
    street: Schema.NonEmptyString,
    cityDistrict: Schema.NonEmptyString,
    city: Schema.NonEmptyString,
    postalCode: Schema.NonEmptyString,
    country: Schema.NonEmptyString,
  }),
  contactEmail: Schema.NonEmptyString,
});

export const accountingDocumentIdentitySchema = Schema.Struct({
  workspaceReservationId: workspaceReservationIdSchema,
  dotyposReservationId: DotyposReservationIdSchema,
  dotyposCustomerId: DotyposCustomerIdSchema,
  locale: Schema.Literals(supportedLocales),
  supplier: accountingSupplierSchema,
  buyer: accountingBuyerSchema,
});

const accountingDocumentDeliverySchema = Schema.Struct({
  email: Schema.Trim.check(Schema.isNonEmpty()),
});

export const coworkAccountingDocumentSnapshotSchema = Schema.Struct({
  ...accountingDocumentIdentitySchema.fields,
  billing: Schema.optionalKey(reservationBillingSelectionSchema),
  delivery: Schema.optionalKey(accountingDocumentDeliverySchema),
  reservation: Schema.Struct({
    kind: Schema.Literal("cowork"),
    date: plainDateStringSchema,
  }),
  quote: coworkReservationQuoteSchema,
});

export const meetingRoomAccountingDocumentSnapshotSchema = Schema.Struct({
  ...accountingDocumentIdentitySchema.fields,
  billing: Schema.optionalKey(reservationBillingSelectionSchema),
  delivery: Schema.optionalKey(accountingDocumentDeliverySchema),
  reservation: Schema.Struct({
    kind: Schema.Literal("meeting-room"),
    startsAt: instantStringSchema,
    endsAt: instantStringSchema,
  }),
  quote: meetingRoomReservationQuoteSchema,
});

export const officeAccountingDocumentSnapshotSchema = Schema.Struct({
  ...accountingDocumentIdentitySchema.fields,
  billing: Schema.optionalKey(reservationBillingSelectionSchema),
  delivery: Schema.optionalKey(accountingDocumentDeliverySchema),
  reservation: officeReservationDetailsSchema,
  quote: officeReservationQuoteSchema,
});

export const tableAccountingDocumentSnapshotSchema = Schema.Struct({
  ...accountingDocumentIdentitySchema.fields,
  billing: Schema.optionalKey(reservationBillingSelectionSchema),
  delivery: Schema.optionalKey(accountingDocumentDeliverySchema),
  reservation: tableReservationDetailsSchema,
  quote: tableReservationQuoteSchema,
});

export const accountingDocumentSnapshotSchema = Schema.Union([
  coworkAccountingDocumentSnapshotSchema,
  meetingRoomAccountingDocumentSnapshotSchema,
  officeAccountingDocumentSnapshotSchema,
  tableAccountingDocumentSnapshotSchema,
]).annotate({
  identifier: "AccountingDocumentSnapshot",
  description:
    "Immutable billing and accepted-price facts used to issue an accounting document.",
});

export type AccountingDocumentSnapshot =
  typeof accountingDocumentSnapshotSchema.Type;

const passPurchaseAccountingSnapshotFacts = Schema.Struct({
  orderId: orderIdSchema,
  dotyposCustomerId: accountingDocumentIdentitySchema.fields.dotyposCustomerId,
  locale: accountingDocumentIdentitySchema.fields.locale,
  supplier: accountingSupplierSchema,
  buyer: accountingBuyerSchema,
  billing: reservationBillingSelectionSchema,
  delivery: accountingDocumentDeliverySchema,
  product: Schema.Union([entryPackProductSchema, unlimitedPassProductSchema]),
  serviceDate: plainDateStringSchema,
  quote: discountQuoteCodec,
});

export const storedPassPurchaseAccountingSnapshotSchema = Schema.Struct({
  ...passPurchaseAccountingSnapshotFacts.fields,
  unlimitedCoffee: Schema.optionalKey(Schema.Literal(true)),
});

export const passPurchaseAccountingSnapshotSchema = Schema.Struct({
  ...passPurchaseAccountingSnapshotFacts.fields,
  coffeeAmountMinor: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
  ),
});

export type PassPurchaseAccountingSnapshot =
  typeof passPurchaseAccountingSnapshotSchema.Type;

export const encodeStoredAccountingDocumentSnapshot = Schema.encodeSync(
  accountingDocumentSnapshotSchema
);

export const decodeStoredAccountingDocumentSnapshot =
  Schema.decodeUnknownEffect(accountingDocumentSnapshotSchema, {
    onExcessProperty: "error",
  });
