import type {
  AccountingDocumentSnapshot,
  accountingSupplierSchema,
} from "@deskohub/workspace-backend/features/accounting/accounting-document-snapshot-schema";

export {
  type AccountingDocumentSnapshot,
  accountingDocumentIdentitySchema,
  accountingDocumentSnapshotSchema,
  coworkAccountingDocumentSnapshotSchema,
  decodeStoredAccountingDocumentSnapshot,
  encodeStoredAccountingDocumentSnapshot,
  meetingRoomAccountingDocumentSnapshotSchema,
  officeAccountingDocumentSnapshotSchema,
  type PassPurchaseAccountingSnapshot,
  storedPassPurchaseAccountingSnapshotSchema,
  tableAccountingDocumentSnapshotSchema,
} from "@deskohub/workspace-backend/features/accounting/accounting-document-snapshot-schema";
export { accountingSnapshotKeyIdSchema } from "@deskohub/workspace-domain/features/accounting/accounting-document-snapshot";

import type {
  DotyposCustomerId,
  DotyposReservationId,
} from "@deskohub/dotypos";
import { Match } from "effect";
import type { PreparedCustomerQuote } from "@/features/checkout/backend/checkout/checkout-pricing.service";
import type { Locale } from "@/features/i18n";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import {
  defaultReservationBillingSelection,
  getReservationInvoiceBuyer,
} from "@/features/reservation/reservation-billing";
import { getTableReservationDetails } from "@/features/reservation/table-reservation";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";
import { companyRegistrationIdSchema } from "./billing-identity";

export { getAccountingDocumentSnapshotFirstServiceDate } from "@deskohub/workspace-backend/features/accounting/accounting-document-service-date";
export {
  companyRegistrationIdSchema,
  vatRegistrationIdSchema,
} from "./billing-identity";

export const workspaceAccountingSupplier: typeof accountingSupplierSchema.Type =
  {
    legalName: workspaceSiteConstants.brand.legalName,
    companyId: companyRegistrationIdSchema.make(
      workspaceSiteConstants.company.identificationNumber
    ),
    vatStatus: workspaceSiteConstants.company.vatStatus,
    address: workspaceSiteConstants.location.address,
    contactEmail: workspaceSiteConstants.contact.infoEmail,
  };

export const makeAccountingDocumentSnapshot = (input: {
  readonly workspaceReservationId: WorkspaceReservationId;
  readonly dotyposReservationId: DotyposReservationId;
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly locale: Locale;
  readonly prepared: PreparedCustomerQuote;
}): AccountingDocumentSnapshot => {
  const billing =
    input.prepared.reservation.billing ?? defaultReservationBillingSelection;
  const buyer = getReservationInvoiceBuyer({
    billing,
    customerName: input.prepared.reservation.name,
  });
  const identity = {
    workspaceReservationId: input.workspaceReservationId,
    dotyposReservationId: input.dotyposReservationId,
    dotyposCustomerId: input.dotyposCustomerId,
    locale: input.locale,
    supplier: workspaceAccountingSupplier,
    buyer: buyer ?? {
      kind: "person" as const,
      legalName: input.prepared.reservation.name,
    },
    billing,
    delivery: { email: input.prepared.reservation.email },
  };

  return Match.value(input.prepared).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: ({ quote, reservation }) => ({
        ...identity,
        reservation: {
          kind: "cowork" as const,
          date: reservation.date,
        },
        quote,
      }),
      "meeting-room": ({ quote, reservation }) => ({
        ...identity,
        reservation: {
          kind: "meeting-room" as const,
          startsAt: reservation.startsAt,
          endsAt: reservation.endsAt,
        },
        quote,
      }),
      table: ({ quote, reservation }) => ({
        ...identity,
        reservation: getTableReservationDetails(reservation),
        quote,
      }),
      office: ({ quote, reservation }) => ({
        ...identity,
        reservation: {
          kind: "office" as const,
          startsOn: reservation.startsOn,
          endsOn: reservation.endsOn,
          seats: reservation.seats,
        },
        quote,
      }),
    })
  );
};
