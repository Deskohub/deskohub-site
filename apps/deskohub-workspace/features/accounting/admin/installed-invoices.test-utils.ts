import { afterAll, afterEach, beforeEach, expect, mock, spyOn } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  type AdministrationInvoiceCancellationInput,
  type AdministrationInvoiceCreateInput,
  AdministrationInvoiceCreationDefaults,
  type AdministrationInvoicePartialCreditInput,
  type AdministrationInvoicePaymentInput,
  CurrentAdministrationCaller,
} from "@deskohub/workspace-admin-api";
import {
  AdministrationCorrectiveDocumentId,
  AdministrationDotyposCustomerId,
  AdministrationInvoiceId,
  AdministrationWorkspaceReservationId,
} from "@deskohub/workspace-admin-api/identifiers";
import type {
  AdministratorSessionOptions,
  recordAdministratorAccess,
} from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { reportVerdict } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import {
  AdminInvoiceArchiveRejected,
  type AdminInvoiceBreadcrumb,
  type AdminInvoiceCancellationPreview,
  AdminInvoiceCancellationRejected,
  type AdminInvoiceCancellationResult,
  AdminInvoiceCreationInProgress,
  type AdminInvoiceCustomer,
  AdminInvoiceCustomerRejected,
  type AdminInvoiceDetail,
  AdminInvoiceEmailAlreadyAccepted,
  type AdminInvoiceListRequest,
  AdminInvoiceNotFound,
  type AdminInvoicePage,
  AdminInvoicePartialCreditRejected,
  type AdminInvoicePartialCreditResult,
  AdminInvoicePaymentRejected,
  type AdminInvoicePdf,
  AdminInvoiceReservationCancellationRejected,
  type AdminInvoiceRetryResult,
  AdminInvoicesRpcs,
  AdminInvoicesUnavailable,
  type AdminInvoiceTableItem,
  type AdminUnreadableInvoice,
  Caller,
  type WorkspaceCacheTag,
  WorkspaceRpcSerialization,
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Logger, Schema } from "effect";
import { RpcServer } from "effect/rpc";
import {
  type administrationHeaders,
  administrationPreviewFixtures,
  serveAdministrationApi,
} from "@/features/administration/installed-administration.test-utils";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";
import { invoicePreviewIdSchema } from "./invoice-preview-id";

export const syntheticSessionCookie =
  "__Secure-better-auth.session_token=synthetic-installed-invoices-session";
export const syntheticOtherSessionCookie =
  "__Secure-better-auth.session_token=synthetic-other-invoices-session";
export const syntheticNoisyCookies = `${syntheticSessionCookie}; NEXT_LOCALE=cs-CZ; ph_synthetic_posthog=synthetic; __Host-workspace-marketing-pending=1`;

export const syntheticAdminUser = {
  id: "synthetic-installed-invoices-admin",
  email: testEmailAddress("installed-invoices-admin"),
  emailVerified: true,
  name: "Synthetic Installed Invoices Admin",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

export const syntheticOtherAdminUser = {
  id: "synthetic-installed-invoices-other-admin",
  email: testEmailAddress("installed-invoices-other-admin"),
  emailVerified: true,
  name: "Synthetic Other Invoices Admin",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

export const syntheticInvoiceId = AdministrationInvoiceId.make(
  "01980000-0000-7000-8000-000000000101"
);
export const syntheticPredecessorId = AdministrationInvoiceId.make(
  "01980000-0000-7000-8000-000000000102"
);
export const syntheticHiddenReplacementId = AdministrationInvoiceId.make(
  "01980000-0000-7000-8000-000000000103"
);
export const syntheticCreditNoteId = AdministrationCorrectiveDocumentId.make(
  "01980000-0000-7000-8000-000000000104"
);
export const syntheticPreviewId = invoicePreviewIdSchema.make(
  "01980000-0000-7000-8000-000000000105"
);
export const syntheticReservationId = AdministrationWorkspaceReservationId.make(
  "01980000-0000-7000-8000-000000000106"
);
const syntheticCustomerId = AdministrationDotyposCustomerId.make(
  "synthetic-dotypos-customer-1"
);

export const installedInvoiceDetailFixture: typeof AdminInvoiceDetail.Type = {
  id: syntheticInvoiceId,
  invoiceNumber: "WS-FV-2026-000101",
  issuedAt: "2026-10-05T09:30:00Z",
  customerId: syntheticCustomerId,
  customerName: "Synthetic Installed Customer",
  reservationId: syntheticReservationId,
  total: "990.00",
  currency: "CZK",
  paymentStatus: "due",
  source: "admin-ui",
  actor: syntheticAdminUser.email,
  delivery: { customer: "accepted", internal: "accepted" },
  needsAttention: false,
  cancellation: null,
  archivedAt: null,
  replacesInvoiceId: syntheticPredecessorId,
  replacedByInvoiceId: syntheticHiddenReplacementId,
  cancellationPlan: {
    customerNotice: "owed",
    reservation: "cancels_reservation",
    partialCreditAllowed: false,
    suggestedCreditAmount: null,
  },
  locale: "cs-CZ",
  serviceDate: "2026-10-05",
  dueDate: "2026-10-19",
  paidOn: null,
  variableSymbol: "2026000101",
  lines: [{ description: "Synthetic desk", price: "990.00" }],
  buyer: {
    kind: "business",
    legalName: "Synthetic Engines s.r.o.",
    companyId: "12345678",
    address: {
      line1: "Test Street 1",
      city: "Prague",
      postalCode: "110 00",
      country: "CZ",
    },
  },
  pdfUrl: `/admin/invoices/${syntheticInvoiceId}/pdf`,
  settlement: {
    _tag: "PaymentRequested",
    dueDate: "2026-10-19",
    variableSymbol: "2026000101",
  },
};

export const installedPredecessorDetailFixture: typeof AdminInvoiceDetail.Type =
  {
    ...installedInvoiceDetailFixture,
    id: syntheticPredecessorId,
    invoiceNumber: "WS-FV-2026-000100",
    replacesInvoiceId: null,
    replacedByInvoiceId: syntheticInvoiceId,
    pdfUrl: `/admin/invoices/${syntheticPredecessorId}/pdf`,
  };

export const installedInvoiceRowFixture: typeof AdminInvoiceTableItem.Type = {
  id: syntheticInvoiceId,
  invoiceNumber: "WS-FV-2026-000101",
  issuedAt: "2026-10-05T09:30:00Z",
  customerId: syntheticCustomerId,
  customerName: "Synthetic Installed Customer",
  reservationId: syntheticReservationId,
  total: "990.00",
  currency: "CZK",
  paymentStatus: "due",
  source: "admin-ui",
  actor: syntheticAdminUser.email,
  actorName: syntheticAdminUser.name,
  delivery: { customer: "accepted", internal: "accepted" },
  needsAttention: false,
  cancellation: null,
  archivedAt: null,
  replacesInvoiceId: syntheticPredecessorId,
  replacedByInvoiceId: syntheticHiddenReplacementId,
};

export const installedUnreadableRowFixture: typeof AdminUnreadableInvoice.Type =
  {
    documentUnavailable: true,
    id: syntheticPredecessorId,
    invoiceNumber: "WS-FV-2026-000100",
    issuedAt: "2026-10-01T08:00:00Z",
    cancelledAt: null,
    archivedAt: null,
    replacesInvoiceId: null,
    replacedByInvoiceId: syntheticInvoiceId,
  };

export const installedInvoicePageFixture: typeof AdminInvoicePage.Type = {
  items: [installedInvoiceRowFixture, installedUnreadableRowFixture],
  total: 2,
  page: 2,
  pageSize: 25,
  pageCount: 2,
};

export const installedCreationDefaultsFixture = Schema.decodeUnknownSync(
  AdministrationInvoiceCreationDefaults
)({
  currencies: [
    { code: "CZK", exponent: 2, name: "Czech koruna" },
    { code: "EUR", exponent: 2, name: "Euro" },
  ],
  defaultCurrency: "CZK",
  defaultServiceDate: "2026-10-05",
  defaultDueDate: "2026-10-19",
  suggestedVariableSymbol: "2026000101",
});

export const installedRecordTag: WorkspaceCacheTag = workspaceCacheTag(
  workspaceCacheTags.reservationRecords
);
export const installedReservationTag: WorkspaceCacheTag = workspaceCacheTag(
  workspaceCacheTags.reservations
);

export const installedInvoicePdfFixture: typeof AdminInvoicePdf.Type = {
  fileName: "WS-FV-2026-000101.pdf",
  bytes: Uint8Array.from([37, 80, 68, 70, 45, 49]),
};

export const installedCorrectivePdfFixture: typeof AdminInvoicePdf.Type = {
  fileName: "WS-OD-2026-000101.pdf",
  bytes: Uint8Array.from([37, 80, 68, 70, 45, 50]),
};

export const installedPartialCreditPdfFixture: typeof AdminInvoicePdf.Type = {
  fileName: "WS-OD-2026-000102.pdf",
  bytes: Uint8Array.from([37, 80, 68, 70, 45, 51]),
};

export const installedPreviewPdfFixture: typeof AdminInvoicePdf.Type = {
  fileName: "WS-FV-2026-000101-preview.pdf",
  bytes: Uint8Array.from([37, 80, 68, 70, 45, 52]),
};

export const installedCustomerFixture: typeof AdminInvoiceCustomer.Type = {
  id: syntheticCustomerId,
  displayName: "Synthetic Installed Customer",
  hasName: true,
  lifecycle: "active",
  email: testEmailAddress("installed-invoice-customer"),
  details: {
    kind: "person",
    email: testEmailAddress("installed-invoice-customer"),
    firstName: "Synthetic",
    lastName: "Customer",
    address: {
      line1: "Test Street 1",
      city: "Prague",
      postalCode: "110 00",
      country: "CZ",
    },
  },
};

export const installedCreateInput: AdministrationInvoiceCreateInput = {
  invoiceId: syntheticInvoiceId,
  customer: {
    kind: "new",
    details: {
      kind: "person",
      email: testEmailAddress("installed-invoice-create"),
      firstName: "Synthetic",
      lastName: "Buyer",
      address: {
        line1: "Test Street 1",
        city: "Prague",
        postalCode: "110 00",
        country: "CZ",
      },
    },
  },
  locale: "cs-CZ",
  serviceDate: "2026-10-05",
  payment: { status: "due", date: "2026-10-19" },
  currency: "CZK",
  lines: [{ description: "Synthetic desk", price: "990.00" }],
};

const installedCancellationPreviewFixture: typeof AdminInvoiceCancellationPreview.Type =
  {
    state: "live",
    invoiceNumber: "WS-FV-2026-000101",
    customerNotice: "owed",
    reservation: {
      reservationId: syntheticReservationId,
      type: "meeting-room",
      product: { kind: "meeting-room" },
      date: "2026-10-10",
      startsAt: "2026-10-10T09:00:00Z",
      endsAt: "2026-10-10T11:00:00Z",
    },
    passStaysActive: "unlimited",
    total: "990.00",
    currency: "CZK",
    creditedAmount: "0.00",
    remainingAmount: "990.00",
    partialCreditAllowed: false,
    suggestedCreditAmount: null,
  };

export const installedCancelResultFixture: typeof AdminInvoiceCancellationResult.Type =
  {
    invoiceId: syntheticInvoiceId,
    outcome: "cancelled",
    cancellation: {
      cancelledAt: "2026-10-06T12:00:00Z",
      cause: "invoice_cancellation",
      source: "admin-ui",
      actor: syntheticAdminUser.email,
      correctiveDocumentNumber: "WS-OD-2026-000101",
      correctiveDocumentIssuedAt: "2026-10-06T12:00:00Z",
      correctiveDocumentPdfUrl: `/admin/invoices/${syntheticInvoiceId}/corrective-document`,
      notices: {
        customer: "accepted",
        internal: "accepted",
        needsAttention: false,
      },
    },
    reservation: {
      reservationId: syntheticReservationId,
      outcome: "cancelled",
      email: "sent",
    },
  };

export const installedRetryResultFixture: typeof AdminInvoiceRetryResult.Type =
  {
    invoiceId: syntheticInvoiceId,
    changed: true,
    needsAttention: false,
    notices: {
      customer: "accepted",
      internal: "accepted",
      needsAttention: false,
    },
    reservationId: syntheticReservationId,
  };

const installedCreditResultFixture: typeof AdminInvoicePartialCreditResult.Type =
  {
    invoiceId: syntheticInvoiceId,
    outcome: "credited",
    partialCredit: {
      id: syntheticCreditNoteId,
      documentNumber: "WS-OD-2026-000102",
      issuedAt: "2026-10-06T12:30:00Z",
      creditedAmount: "100.00",
      currency: "CZK",
      cause: "partial_credit",
      source: "admin-ui",
      actor: syntheticAdminUser.email,
      pdfUrl: `/admin/invoices/${syntheticInvoiceId}/credit-notes/${syntheticCreditNoteId}/pdf`,
      notices: {
        customer: "not_owed",
        internal: "accepted",
        needsAttention: false,
      },
    },
  };

interface RecordedInvoiceRpcCall {
  readonly rpc: string;
  readonly locale: string;
  readonly actorAccountId: string;
  readonly payload: unknown;
}

interface InstalledInvoicesApiOptions extends AdministratorSessionOptions {
  readonly review?: boolean;
  readonly previewOwnerAccountId?: string;
  readonly listInvoices?: (
    payload: typeof AdminInvoiceListRequest.Type
  ) => Effect.Effect<typeof AdminInvoicePage.Type, AdminInvoicesUnavailable>;
  readonly getInvoice?: (
    invoiceId: string
  ) => Effect.Effect<
    typeof AdminInvoiceDetail.Type,
    AdminInvoiceNotFound | AdminInvoicesUnavailable
  >;
  readonly getInvoiceBreadcrumb?: (
    invoiceId: string
  ) => Effect.Effect<
    typeof AdminInvoiceBreadcrumb.Type,
    AdminInvoicesUnavailable
  >;
  readonly getInvoicePdf?: (
    invoiceId: string
  ) => Effect.Effect<
    typeof AdminInvoicePdf.Type,
    AdminInvoiceNotFound | AdminInvoicesUnavailable
  >;
  readonly getInvoiceCorrectiveDocumentPdf?: (
    invoiceId: string
  ) => Effect.Effect<
    typeof AdminInvoicePdf.Type,
    AdminInvoiceNotFound | AdminInvoicesUnavailable
  >;
  readonly getInvoicePartialCreditPdf?: (payload: {
    readonly invoiceId: string;
    readonly creditNoteId: string;
  }) => Effect.Effect<
    typeof AdminInvoicePdf.Type,
    AdminInvoiceNotFound | AdminInvoicesUnavailable
  >;
  readonly getInvoicePreviewPdf?: (
    previewId: string,
    actorAccountId: string
  ) => Effect.Effect<
    typeof AdminInvoicePdf.Type,
    AdminInvoiceNotFound | AdminInvoicesUnavailable
  >;
  readonly getInvoiceCreationDefaults?: () => Effect.Effect<
    typeof installedCreationDefaultsFixture,
    AdminInvoicesUnavailable
  >;
  readonly searchInvoiceCustomers?: (
    query: string
  ) => Effect.Effect<
    ReadonlyArray<typeof AdminInvoiceCustomer.Type>,
    AdminInvoicesUnavailable
  >;
  readonly previewInvoice?: (
    input: AdministrationInvoiceCreateInput
  ) => Effect.Effect<
    Uint8Array,
    AdminInvoiceCustomerRejected | AdminInvoicesUnavailable
  >;
  readonly createInvoice?: (
    input: AdministrationInvoiceCreateInput
  ) => Effect.Effect<
    {
      readonly result: {
        readonly invoiceId: typeof AdministrationInvoiceId.Type;
        readonly invoiceNumber: string;
        readonly changed: boolean;
        readonly needsAttention: boolean;
      };
      readonly invalidated: readonly WorkspaceCacheTag[];
    },
    | AdminInvoiceCustomerRejected
    | AdminInvoiceCreationInProgress
    | AdminInvoicesUnavailable
  >;
  readonly previewInvoiceCancellation?: (
    invoiceId: string
  ) => Effect.Effect<
    typeof AdminInvoiceCancellationPreview.Type,
    | AdminInvoiceNotFound
    | AdminInvoiceCancellationRejected
    | AdminInvoicesUnavailable
  >;
  readonly cancelInvoice?: (
    input: AdministrationInvoiceCancellationInput & {
      readonly invoiceId: typeof AdministrationInvoiceId.Type;
    }
  ) => Effect.Effect<
    {
      readonly result: typeof AdminInvoiceCancellationResult.Type;
      readonly invalidated: readonly WorkspaceCacheTag[];
    },
    | AdminInvoiceNotFound
    | AdminInvoiceCancellationRejected
    | AdminInvoiceReservationCancellationRejected
    | AdminInvoicesUnavailable
  >;
  readonly archiveInvoice?: (invoiceId: string) => Effect.Effect<
    {
      readonly result: {
        readonly invoiceId: typeof AdministrationInvoiceId.Type;
        readonly archivedAt: string;
        readonly changed: boolean;
      };
      readonly invalidated: readonly WorkspaceCacheTag[];
    },
    | AdminInvoiceNotFound
    | AdminInvoiceArchiveRejected
    | AdminInvoicesUnavailable
  >;
  readonly resendInvoice?: (invoiceId: string) => Effect.Effect<
    {
      readonly result: typeof AdminInvoiceRetryResult.Type;
      readonly invalidated: readonly WorkspaceCacheTag[];
    },
    | AdminInvoiceNotFound
    | AdminInvoiceEmailAlreadyAccepted
    | AdminInvoicesUnavailable
  >;
  readonly markInvoicePaid?: (
    input: AdministrationInvoicePaymentInput & {
      readonly invoiceId: typeof AdministrationInvoiceId.Type;
    }
  ) => Effect.Effect<
    {
      readonly result: {
        readonly invoiceId: typeof AdministrationInvoiceId.Type;
        readonly paidOn: string;
        readonly changed: boolean;
      };
      readonly invalidated: readonly WorkspaceCacheTag[];
    },
    | AdminInvoiceNotFound
    | AdminInvoicePaymentRejected
    | AdminInvoicesUnavailable
  >;
  readonly creditInvoice?: (
    input: AdministrationInvoicePartialCreditInput & {
      readonly invoiceId: typeof AdministrationInvoiceId.Type;
    }
  ) => Effect.Effect<
    {
      readonly result: typeof AdminInvoicePartialCreditResult.Type;
      readonly invalidated: readonly WorkspaceCacheTag[];
    },
    | AdminInvoiceNotFound
    | AdminInvoicePartialCreditRejected
    | AdminInvoicesUnavailable
  >;
}

const serveInstalledInvoicesApi = (
  expected: PreviewProofTarget,
  options: InstalledInvoicesApiOptions,
  access: ReturnType<typeof recordAdministratorAccess>,
  disposables: (() => Promise<void>)[]
) => {
  const handlerCalls: RecordedInvoiceRpcCall[] = [];

  const recordCall = <P>(rpc: string, payload: P) =>
    Effect.gen(function* () {
      const { locale } = yield* Caller;
      const { actor } = yield* CurrentAdministrationCaller;
      handlerCalls.push({
        rpc,
        locale,
        actorAccountId: actor.accountId,
        payload,
      });
      return actor.accountId;
    });

  const previewOwner = options.previewOwnerAccountId ?? syntheticAdminUser.id;

  const defaultInvoiceDetail = (invoiceId: string) => {
    if (invoiceId === syntheticInvoiceId) {
      return Effect.succeed(installedInvoiceDetailFixture);
    }
    if (invoiceId === syntheticPredecessorId) {
      return Effect.succeed(installedPredecessorDetailFixture);
    }
    return Effect.fail(new AdminInvoiceNotFound());
  };

  const defaultPdf = (matches: boolean, pdf: typeof AdminInvoicePdf.Type) =>
    matches ? Effect.succeed(pdf) : Effect.fail(new AdminInvoiceNotFound());

  const defaultCancellationPreview = (invoiceId: string) =>
    invoiceId === syntheticInvoiceId
      ? Effect.succeed(installedCancellationPreviewFixture)
      : Effect.fail(new AdminInvoiceNotFound());

  const handlers = AdminInvoicesRpcs.toLayer(
    AdminInvoicesRpcs.of({
      "AdminInvoices.listInvoices": (query) =>
        recordCall("AdminInvoices.listInvoices", query).pipe(
          Effect.andThen(
            options.listInvoices
              ? options.listInvoices(query)
              : Effect.succeed(installedInvoicePageFixture)
          )
        ),
      "AdminInvoices.getInvoice": ({ invoiceId }) =>
        recordCall("AdminInvoices.getInvoice", { invoiceId }).pipe(
          Effect.andThen(
            options.getInvoice
              ? options.getInvoice(invoiceId)
              : defaultInvoiceDetail(invoiceId)
          )
        ),
      "AdminInvoices.getInvoiceBreadcrumb": ({ invoiceId }) =>
        recordCall("AdminInvoices.getInvoiceBreadcrumb", { invoiceId }).pipe(
          Effect.andThen(
            options.getInvoiceBreadcrumb
              ? options.getInvoiceBreadcrumb(invoiceId)
              : Effect.succeed({
                  invoiceNumber:
                    invoiceId === syntheticInvoiceId
                      ? installedInvoiceDetailFixture.invoiceNumber
                      : null,
                })
          )
        ),
      "AdminInvoices.getInvoicePdf": ({ invoiceId }) =>
        recordCall("AdminInvoices.getInvoicePdf", { invoiceId }).pipe(
          Effect.andThen(
            options.getInvoicePdf
              ? options.getInvoicePdf(invoiceId)
              : defaultPdf(
                  invoiceId === syntheticInvoiceId,
                  installedInvoicePdfFixture
                )
          )
        ),
      "AdminInvoices.getInvoiceCorrectiveDocumentPdf": ({ invoiceId }) =>
        recordCall("AdminInvoices.getInvoiceCorrectiveDocumentPdf", {
          invoiceId,
        }).pipe(
          Effect.andThen(
            options.getInvoiceCorrectiveDocumentPdf
              ? options.getInvoiceCorrectiveDocumentPdf(invoiceId)
              : defaultPdf(
                  invoiceId === syntheticInvoiceId,
                  installedCorrectivePdfFixture
                )
          )
        ),
      "AdminInvoices.getInvoicePartialCreditPdf": (payload) =>
        recordCall("AdminInvoices.getInvoicePartialCreditPdf", payload).pipe(
          Effect.andThen(
            options.getInvoicePartialCreditPdf
              ? options.getInvoicePartialCreditPdf(payload)
              : defaultPdf(
                  payload.invoiceId === syntheticInvoiceId &&
                    payload.creditNoteId === syntheticCreditNoteId,
                  installedPartialCreditPdfFixture
                )
          )
        ),
      "AdminInvoices.getInvoicePreviewPdf": ({ previewId }) =>
        recordCall("AdminInvoices.getInvoicePreviewPdf", { previewId }).pipe(
          Effect.flatMap((actorAccountId) => {
            if (options.getInvoicePreviewPdf) {
              return options.getInvoicePreviewPdf(previewId, actorAccountId);
            }
            return defaultPdf(
              previewId === syntheticPreviewId &&
                actorAccountId === previewOwner,
              installedPreviewPdfFixture
            );
          })
        ),
      "AdminInvoices.getInvoiceCreationDefaults": () =>
        recordCall("AdminInvoices.getInvoiceCreationDefaults", undefined).pipe(
          Effect.andThen(
            options.getInvoiceCreationDefaults
              ? options.getInvoiceCreationDefaults()
              : Effect.succeed(installedCreationDefaultsFixture)
          )
        ),
      "AdminInvoices.previewInvoice": (input) =>
        recordCall("AdminInvoices.previewInvoice", input).pipe(
          Effect.andThen(
            options.previewInvoice
              ? options.previewInvoice(input)
              : Effect.succeed(installedPreviewPdfFixture.bytes)
          )
        ),
      "AdminInvoices.createInvoice": (input) =>
        recordCall("AdminInvoices.createInvoice", input).pipe(
          Effect.andThen(
            options.createInvoice
              ? options.createInvoice(input)
              : reportVerdict("changed").pipe(
                  Effect.as({
                    result: {
                      invoiceId: input.invoiceId,
                      invoiceNumber: "WS-FV-2026-000101",
                      changed: true,
                      needsAttention: false,
                    },
                    invalidated: [installedRecordTag],
                  })
                )
          )
        ),
      "AdminInvoices.searchInvoiceCustomers": ({ query }) =>
        recordCall("AdminInvoices.searchInvoiceCustomers", { query }).pipe(
          Effect.andThen(
            options.searchInvoiceCustomers
              ? options.searchInvoiceCustomers(query)
              : Effect.succeed([installedCustomerFixture])
          )
        ),
      "AdminInvoices.previewInvoiceCancellation": ({ invoiceId }) =>
        recordCall("AdminInvoices.previewInvoiceCancellation", {
          invoiceId,
        }).pipe(
          Effect.andThen(
            options.previewInvoiceCancellation
              ? options.previewInvoiceCancellation(invoiceId)
              : defaultCancellationPreview(invoiceId)
          )
        ),
      "AdminInvoices.cancelInvoice": (input) =>
        recordCall("AdminInvoices.cancelInvoice", input).pipe(
          Effect.andThen(
            options.cancelInvoice
              ? options.cancelInvoice(input)
              : reportVerdict("changed").pipe(
                  Effect.as({
                    result: installedCancelResultFixture,
                    invalidated: [installedRecordTag, installedReservationTag],
                  })
                )
          )
        ),
      "AdminInvoices.archiveInvoice": ({ invoiceId }) =>
        recordCall("AdminInvoices.archiveInvoice", { invoiceId }).pipe(
          Effect.andThen(
            options.archiveInvoice
              ? options.archiveInvoice(invoiceId)
              : reportVerdict("changed").pipe(
                  Effect.as({
                    result: {
                      invoiceId,
                      archivedAt: "2026-10-07T08:00:00Z",
                      changed: true,
                    },
                    invalidated: [installedRecordTag],
                  })
                )
          )
        ),
      "AdminInvoices.resendInvoice": ({ invoiceId }) =>
        recordCall("AdminInvoices.resendInvoice", { invoiceId }).pipe(
          Effect.andThen(
            options.resendInvoice
              ? options.resendInvoice(invoiceId)
              : reportVerdict("changed").pipe(
                  Effect.as({
                    result: installedRetryResultFixture,
                    invalidated: [installedRecordTag],
                  })
                )
          )
        ),
      "AdminInvoices.creditInvoice": (input) =>
        recordCall("AdminInvoices.creditInvoice", input).pipe(
          Effect.andThen(
            options.creditInvoice
              ? options.creditInvoice(input)
              : reportVerdict("changed").pipe(
                  Effect.as({
                    result: installedCreditResultFixture,
                    invalidated: [installedRecordTag],
                  })
                )
          )
        ),
      "AdminInvoices.markInvoicePaid": (input) =>
        recordCall("AdminInvoices.markInvoicePaid", input).pipe(
          Effect.andThen(
            options.markInvoicePaid
              ? options.markInvoicePaid(input)
              : reportVerdict("changed").pipe(
                  Effect.as({
                    result: {
                      invoiceId: input.invoiceId,
                      paidOn: input.paidOn,
                      changed: true,
                    },
                    invalidated: [installedRecordTag],
                  })
                )
          )
        ),
    })
  );

  const handlersLayer = Layer.mergeAll(
    handlers,
    access.layer,
    WorkspaceRpcSerialization,
    Logger.layer([])
  );
  const answer = serveAdministrationApi(expected, disposables, (path) =>
    RpcServer.layerHttp({
      group: AdminInvoicesRpcs,
      path,
      protocol: "http",
      disableFatalDefects: true,
    }).pipe(Layer.provide(handlersLayer))
  );

  const { forwardedCookies, sessionQueries, grantLookups, actionLog } = access;
  return {
    forwardedCookies,
    sessionQueries,
    grantLookups,
    actionLog,
    handlerCalls,
    answer,
  };
};

export {
  AdminInvoiceArchiveRejected,
  AdminInvoiceCancellationRejected,
  AdminInvoiceCreationInProgress,
  AdminInvoiceCustomerRejected,
  AdminInvoiceEmailAlreadyAccepted,
  AdminInvoiceNotFound,
  AdminInvoicePartialCreditRejected,
  AdminInvoicePaymentRejected,
  AdminInvoiceReservationCancellationRejected,
  AdminInvoicesUnavailable,
};

export const monitorWebsiteInvoiceProviders = async () => {
  let localDbBuilds = 0;
  let localDotyposBuilds = 0;
  const { WorkspaceDatabase } = await import("@/db/database.service");
  const { makeRecordingWorkspaceDatabase } = await import(
    "@/shared/testing/workspace-recording-database.test-utils"
  );
  const recordedDatabase = await makeRecordingWorkspaceDatabase();
  const originalDatabaseLayer = WorkspaceDatabase.Default;
  WorkspaceDatabase.Default = Layer.unwrap(
    Effect.sync(() => {
      localDbBuilds += 1;
      return recordedDatabase.layer;
    })
  );

  const dotyposConfig = await import("@/shared/backend/config/dotypos.config");
  mock.module("@/shared/backend/config/dotypos.config", () => ({
    ...dotyposConfig,
    WorkspaceDotyposLayer: Layer.effectDiscard(
      Effect.sync(() => {
        localDotyposBuilds += 1;
      })
    ),
  }));

  afterAll(() => {
    WorkspaceDatabase.Default = originalDatabaseLayer;
  });
  beforeEach(() => {
    localDbBuilds = 0;
    localDotyposBuilds = 0;
  });
  return () => {
    expect(localDbBuilds).toBe(0);
    expect(localDotyposBuilds).toBe(0);
  };
};

export const installedInvoicePreviews = (
  requestHeaders: ReturnType<typeof administrationHeaders>,
  makeAccess: typeof recordAdministratorAccess
) => {
  const { openBootSession, disposables, openAdministrationPreview } =
    administrationPreviewFixtures();
  const workspaceLogs = captureWorkspaceLogs();
  const ambientFetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        throw new Error("unexpected ambient fetch");
      },
      { preconnect: () => {} }
    )
  );

  afterAll(() => {
    ambientFetch.mockRestore();
  });
  beforeEach(() => {
    ambientFetch.mockClear();
  });
  afterEach(() => {
    workspaceLogs.reset();
    expect(ambientFetch).not.toHaveBeenCalled();
  });

  const openInstalledInvoicesPreview = (
    target: PreviewProofTarget,
    options: InstalledInvoicesApiOptions
  ) => {
    const adminAccess = makeAccess({
      ...options,
      isReviewAccount: () => Effect.succeed(options.review ?? false),
    });
    return openAdministrationPreview(
      target,
      serveInstalledInvoicesApi(target, options, adminAccess, disposables)
    );
  };

  type InstalledInvoicesPreview = Awaited<
    ReturnType<typeof openInstalledInvoicesPreview>
  >;

  const runInInstalledPreview = <A>(
    preview: Pick<InstalledInvoicesPreview, "session" | "origin">,
    headers: Headers,
    run: () => Promise<A>,
    path = "/cs-CZ/admin/invoices"
  ) =>
    withPreviewFrontendSession(
      preview.session,
      new Request(`${preview.origin}${path}`),
      () => requestHeaders.run(headers, run)
    );

  const expectLogsExcludeCredentials = () => {
    const serialized = JSON.stringify(workspaceLogs.records());
    expect(serialized.includes(syntheticSessionCookie)).toBe(false);
    expect(serialized.includes("synthetic-installed-invoices-session")).toBe(
      false
    );
    expect(serialized.includes(syntheticAdminUser.email)).toBe(false);
    expect(serialized.includes(syntheticAdminUser.id)).toBe(false);
  };

  return {
    openBootSession,
    openInstalledInvoicesPreview,
    runInInstalledPreview,
    expectLogsExcludeCredentials,
  };
};
