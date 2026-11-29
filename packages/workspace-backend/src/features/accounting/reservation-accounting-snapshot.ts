import type {
  DotyposCustomerId,
  DotyposReservationId,
} from "@deskohub/dotypos";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { getReservationInvoiceBuyer } from "@deskohub/workspace-domain/features/accounting/reservation-invoice-buyer";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { getTableReservationDetails } from "@deskohub/workspace-domain/features/reservation/table-reservation-pricing";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Match } from "effect";
import type { PreparedCustomerQuote } from "../checkout/backend/checkout/checkout-pricing.service";
import {
  type AccountingDocumentSnapshot,
  accountingSupplierSchema,
} from "./accounting-document-snapshot-schema";

export const workspaceAccountingSupplier: typeof accountingSupplierSchema.Type =
  {
    legalName: workspaceSiteConstants.brand.legalName,
    companyId: accountingSupplierSchema.fields.companyId.make(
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
  const billing = input.prepared.reservation.billing ?? {
    purpose: "personal" as const,
    invoice: "none" as const,
  };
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
