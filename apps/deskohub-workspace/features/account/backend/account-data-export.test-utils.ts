import {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { AccountAuthExportRecords } from "@deskohub/workspace-backend/features/account/backend/auth/account-auth-export-records";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Data, Effect, Layer } from "effect";
import type { Invoice } from "@/features/accounting/backend/invoice.repository";
import { InvoiceRepository } from "@/features/accounting/backend/invoice.repository";
import { InvoiceCancellationRepository } from "@/features/accounting/backend/invoice-cancellation.repository";
import { InvoiceEmailDeliveryRepository } from "@/features/accounting/backend/invoice-email-delivery.repository";
import {
  correctiveDocumentNumberSchema,
  makeCorrectiveDocument,
} from "@/features/accounting/corrective-document";
import { invoiceNumberSchema } from "@/features/accounting/invoice";
import { makeCoworkInvoiceDocument } from "@/features/accounting/invoice.test-utils";
import { invoiceIdSchema } from "@/features/accounting/manual-invoice";
import { DiscountApplicationRepository } from "@/features/checkout/backend/repositories/discount-application.repository";
import { LatePaymentRecoveryRepository } from "@/features/checkout/backend/repositories/late-payment-recovery.repository";
import { LegalEvidenceEventRepository } from "@/features/checkout/backend/repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "@/features/checkout/backend/repositories/payment-attempt.repository";
import { discountIdSchema } from "@/features/discounts/contracts";
import { AnalyticsConsentLedger } from "@/features/legal/backend/analytics-consent-ledger";
import { MarketingConsentLedger } from "@/features/legal/backend/marketing-consent-ledger";
import { CustomerBookedReservations } from "@/features/reservation/backend/customer-booked-reservations";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { ReservationAccessRepository } from "@/features/reservation-access/backend/reservation-access.repository";
import { WithdrawalRepository } from "@/features/withdrawal/backend/withdrawal.repository";
import {
  CustomerAccountAccessError,
  customerAccountIdSchema,
} from "../customer-account";
import { CurrentCustomerAccount } from "./current-customer-account";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import type { CustomerAccountSession } from "./customer-authentication.service";
import { testSessionProfile } from "./customer-authentication.test-utils";
import { CustomerDotyposAdapter } from "./customer-dotypos-adapter.service";

type ServiceOf<T> = T extends { readonly Service: infer S } ? S : never;
type ReadOf<T, K extends keyof ServiceOf<T>> = ServiceOf<T>[K] extends (
  ...args: never[]
) => infer R
  ? R
  : ServiceOf<T>[K];

/** What every source answers, in its owner's own types. */
type OwnerAnswers = {
  readonly resolve: ReadOf<typeof CurrentCustomerAccount, "resolve">;
  readonly session: ReadOf<typeof CurrentCustomerAccount, "requireActive">;
  readonly activity: ReadOf<
    typeof CustomerAccountLinkRepository,
    "findActivityState"
  >;
  readonly profile: ReadOf<
    typeof CustomerDotyposAdapter,
    "readCustomerProfile"
  >;
  readonly workspaceReservations: ReadOf<
    typeof WorkspaceReservationRepository,
    "listForCustomer"
  >;
  readonly bookedReservations: ReadOf<
    typeof CustomerBookedReservations,
    "listForCustomer"
  >;
  readonly payments: ReadOf<
    typeof PaymentAttemptRepository,
    "listForReservations"
  >;
  readonly latePaymentRecoveries: ReadOf<
    typeof LatePaymentRecoveryRepository,
    "listForReservations"
  >;
  readonly discountApplications: ReadOf<
    typeof DiscountApplicationRepository,
    "listForReservations"
  >;
  readonly invoices: ReadOf<
    typeof InvoiceRepository,
    "listMetadataForCustomer"
  >;
  readonly invoiceDeliveries: ReadOf<
    typeof InvoiceEmailDeliveryRepository,
    "listForCustomer"
  >;
  readonly marketingConsent: ReadOf<typeof MarketingConsentLedger, "find">;
  readonly replacedMarketingConsents: ReadOf<
    typeof MarketingConsentLedger,
    "listReplaced"
  >;
  readonly legalEvidenceEvents: ReadOf<
    typeof LegalEvidenceEventRepository,
    "listForReservations"
  >;
  readonly accessGrants: ReadOf<
    typeof ReservationAccessRepository,
    "listForReservations"
  >;
  readonly issuedPins: ReadOf<
    typeof ReservationAccessRepository,
    "listIssuedPinsForReservations"
  >;
  readonly withdrawals: ReadOf<
    typeof WithdrawalRepository,
    "listRecordsForAccount"
  >;
  readonly passkeys: ReadOf<typeof AccountAuthExportRecords, "passkeys">;
  readonly connectedAssistants: ReadOf<
    typeof AccountAuthExportRecords,
    "connectedAssistants"
  >;
  readonly analyticsConsentDecisions: ReadOf<
    typeof AnalyticsConsentLedger,
    "listForAccount"
  >;
  /** The decrypted invoices the export renders as PDFs. */
  readonly invoiceDocuments: ReadOf<
    typeof InvoiceRepository,
    "listBoundedForCustomer"
  >;
  readonly correctiveDocument: ReadOf<
    typeof InvoiceCancellationRepository,
    "loadCorrectiveDocument"
  >;
};

/** Requested by the route tests to fail an owner read with a synthetic cause. */
export class SyntheticSourceFailure extends Data.TaggedError(
  "SyntheticSourceFailure"
) {}

type WithSyntheticFailure<A> = Effect.Effect<
  Effect.Success<A>,
  Effect.Error<A> | SyntheticSourceFailure
>;

/** What every source of the account data export answers, at read time. */
export type AccountDataExportSources = Omit<
  OwnerAnswers,
  "profile" | "payments"
> & {
  readonly profile: WithSyntheticFailure<OwnerAnswers["profile"]>;
  readonly payments: WithSyntheticFailure<OwnerAnswers["payments"]>;
};

export const unreadableExportQuery = (cause: unknown) =>
  new EffectDrizzleQueryError({ query: "select", params: [], cause });

export const unreadableExportProfile = (cause: unknown) =>
  new DotyposUnavailable({
    operation: "getCustomer",
    request: "customer.get",
    reason: "server",
    cause,
  });

/** One source read as the export made it: the source's name and its input. */
export type AccountDataExportRead = {
  readonly source: keyof AccountDataExportSources;
  readonly input?: string | object;
};

export const exportAccountId = customerAccountIdSchema.make(
  "5b6f31d0-2c1a-4f0e-9a3d-6c7b8e2f1a42"
);
export const exportCustomerId = DotyposCustomerIdSchema.make(
  "dotypos-customer-export"
);
export const exportReservationId = workspaceReservationIdSchema.make(
  "018f47d2-8f7c-7c5e-9f9a-6ef21f90cc01"
);
export const exportDotyposReservationId = DotyposReservationIdSchema.make(
  "dotypos-reservation-export"
);
/** A Dotypos reservation without a Workspace record, booked at the desk. */
export const deskDotyposReservationId = DotyposReservationIdSchema.make(
  "dotypos-reservation-desk"
);

const at = (instant: string) => Temporal.Instant.from(instant);
const czk = (value: number) => ({ value, exponent: 2, currency: "CZK" });

const exportCorrectiveDocumentNumber =
  correctiveDocumentNumberSchema.make("WS-OD-2026-000007");

/** The customer's one invoice, cancelled by a credit note. */
export const exportInvoice: Invoice = (() => {
  const document = makeCoworkInvoiceDocument("cs-CZ");
  return {
    id: invoiceIdSchema.make("018f47d2-8f7c-7c5e-9f9a-6ef21f90cb25"),
    workspaceReservationId: null,
    paymentAttemptId: null,
    dotyposCustomerId: exportCustomerId,
    invoiceNumber: document.invoiceNumber,
    issuedAt: at("2026-08-01T08:07:00Z"),
    document,
    recordedPayment: null,
    cancellation: {
      cancelledAt: at("2026-08-25T09:00:00Z"),
      cause: "invoice_cancellation",
      correctiveDocumentNumber: exportCorrectiveDocumentNumber,
    },
    partialCredits: [],
    archivedAt: null,
    replacesInvoiceId: null,
    replacedByInvoiceId: null,
  };
})();

/** The credit note that cancelled `exportInvoice`. */
export const exportCorrectiveDocument = makeCorrectiveDocument({
  invoice: exportInvoice,
  cause: "invoice_cancellation",
  actor: {
    source: "admin-ui",
    administrator: {
      accountId: customerAccountIdSchema.make(
        "5b6f31d0-2c1a-4f0e-9a3d-6c7b8e2f1a02"
      ),
      email: testEmailAddress("administrator"),
    },
  },
  documentNumber: exportCorrectiveDocumentNumber,
  issuedAt: at("2026-08-25T09:00:00Z"),
});

const exportSession: CustomerAccountSession = {
  accountId: exportAccountId,
  email: testEmailAddress("account-data-export"),
  deletionRequested: false,
  localePreference: "cs-CZ",
  ...testSessionProfile,
};

/**
 * A linked, active, verified account whose customer has one record in every
 * section. Synthetic values only.
 */
export const syntheticExportSources = (): AccountDataExportSources => ({
  resolve: Effect.succeed({
    kind: "linked",
    account: {
      accountId: exportAccountId,
      dotyposCustomerId: exportCustomerId,
    },
    autoLinked: false,
    session: exportSession,
    reviewMarker: "absent",
  }),
  session: Effect.succeed(exportSession),
  activity: Effect.succeed({
    kind: "active",
    email: testEmailAddress("account-data-export"),
    deletionRequestedAt: null,
  }),
  profile: Effect.succeed({
    firstName: "Ada",
    lastName: "Synthetic",
    phone: null,
    billing: null,
  }),
  workspaceReservations: Effect.succeed([
    {
      id: exportReservationId,
      dotyposReservationId: exportDotyposReservationId,
      reservationPurpose: "personal",
      reservationState: "confirmed",
      paymentState: "paid",
      fulfillmentState: "fulfilled",
      locale: "en-US",
      reservationCreatedAt: at("2026-08-01T08:00:00Z"),
      reservationConfirmedAt: at("2026-08-01T08:05:00Z"),
      reservationCancelledAt: null,
      paidAt: at("2026-08-01T08:04:00Z"),
      fulfilledAt: at("2026-08-01T08:06:00Z"),
      product: { kind: "cowork", entryTier: "basic", coffee: false },
    },
  ]),
  bookedReservations: Effect.succeed([
    {
      dotyposReservationId: exportDotyposReservationId,
      status: "CONFIRMED",
      heldFrom: at("2026-08-10T07:00:00Z"),
      heldUntil: at("2026-08-10T15:00:00Z"),
      seats: 1,
    },
    {
      dotyposReservationId: deskDotyposReservationId,
      status: "CONFIRMED",
      heldFrom: at("2026-08-12T07:00:00Z"),
      heldUntil: at("2026-08-12T15:00:00Z"),
      seats: 2,
    },
  ]),
  payments: Effect.succeed([
    {
      workspaceReservationId: exportReservationId,
      provider: "nexi",
      state: "paid",
      refundState: "not_required",
      amount: czk(45_050),
      refundedAmount: null,
      refundedAt: null,
      createdAt: at("2026-08-01T08:01:00Z"),
      updatedAt: at("2026-08-01T08:04:00Z"),
    },
  ]),
  latePaymentRecoveries: Effect.succeed([]),
  discountApplications: Effect.succeed([
    {
      workspaceReservationId: exportReservationId,
      sequence: 0,
      publicDiscountId: discountIdSchema.make("synthetic-discount"),
      label: "Synthetic discount",
      subtotalBefore: czk(50_050),
      appliedAmount: czk(5000),
      subtotalAfter: czk(45_050),
      createdAt: at("2026-08-01T08:01:00Z"),
    },
  ]),
  invoices: Effect.succeed([
    {
      invoiceNumber: invoiceNumberSchema.make("WS-FV-2026-000042"),
      issuedAt: at("2026-08-01T08:07:00Z"),
      numberingYear: 2026,
      numberingSequence: 42,
      workspaceReservationId: null,
      paymentAttemptId: null,
      documentSnapshotRecordedAt: null,
      cancellation: null,
      partialCredits: [],
      archivedAt: null,
    },
  ]),
  invoiceDeliveries: Effect.succeed([
    {
      invoiceNumber: invoiceNumberSchema.make("WS-FV-2026-000042"),
      state: "accepted",
      createdAt: at("2026-08-01T08:07:30Z"),
      acceptedAt: at("2026-08-01T08:07:31Z"),
    },
  ]),
  marketingConsent: Effect.succeed(null),
  replacedMarketingConsents: Effect.succeed([
    {
      documentHash: "synthetic-marketing-document",
      locale: "cs-CZ",
      grantedAt: at("2026-06-01T08:00:00Z"),
      withdrawnAt: at("2026-06-02T08:00:00Z"),
      grantSource: "account",
      replacedAt: at("2026-06-03T08:00:00Z"),
    },
  ]),
  legalEvidenceEvents: Effect.succeed([
    {
      workspaceReservationId: exportReservationId,
      documentKey: "terms",
      documentPath: "/en-US/terms",
      documentHash: "0".repeat(64),
      hashAlgorithm: "sha256",
      accepted: true,
      acceptedAt: at("2026-08-01T08:00:30Z"),
      locale: "en-US",
      source: "reservation_form",
      earlyPerformanceConsent: true,
    },
  ]),
  accessGrants: Effect.succeed([
    {
      workspaceReservationId: exportReservationId,
      state: "issued",
      scheduledAccessStartsAt: at("2026-08-10T06:45:00Z"),
      accessStartsAt: at("2026-08-10T06:45:00Z"),
      accessEndsAt: at("2026-08-10T15:15:00Z"),
      issuedAt: at("2026-08-10T06:30:00Z"),
    },
  ]),
  issuedPins: Effect.succeed([
    {
      workspaceReservationId: exportReservationId,
      validFrom: at("2026-08-09T06:00:00Z"),
      validUntil: at("2026-08-09T16:00:00Z"),
      issuedAt: at("2026-08-08T06:30:00Z"),
      retiredAt: at("2026-08-08T09:00:00Z"),
      retirementReason: "booking_moved",
    },
  ]),
  passkeys: Effect.succeed([
    {
      name: "Synthetic laptop key",
      provider: "iCloud Keychain",
      createdAt: "2026-07-01T08:00:00.000Z",
    },
  ]),
  connectedAssistants: Effect.succeed([
    {
      clientId: "https://assistant.example/client.json",
      name: "Synthetic Assistant",
      host: "assistant.example",
      scopes: ["reservations:read"],
      administration: false,
      connectedAt: "2026-07-02T08:00:00.000Z",
      updatedAt: "2026-07-02T08:00:00.000Z",
    },
  ]),
  analyticsConsentDecisions: Effect.succeed([
    {
      decision: "grant",
      documentHash: "synthetic-privacy-notice",
      locale: "cs-CZ",
      decidedAt: at("2026-07-03T08:00:00Z"),
      source: "banner",
    },
  ]),
  invoiceDocuments: Effect.succeed([exportInvoice]),
  correctiveDocument: Effect.succeed(exportCorrectiveDocument),
  withdrawals: Effect.succeed([
    {
      contractKind: "reservation",
      contractId: exportReservationId,
      contractLabel: "Office · 10. 8. 2026",
      submittedAt: at("2026-08-02T09:00:00Z"),
      paidAmount: { value: 45_050, exponent: 2, currency: "CZK" },
      refundAmount: { value: 45_050, exponent: 2, currency: "CZK" },
      status: "completed",
    },
  ]),
});

/**
 * Every session the export refuses, each as a change to the synthetic
 * sources: signed out, unverified, unlinked, a review account, a session
 * that ended or changed account, and a requested, pending, or completed
 * deletion.
 */
export const accountDataExportRefusals: readonly [
  name: string,
  refuse: (sources: AccountDataExportSources) => AccountDataExportSources,
][] = [
  [
    "signed out",
    (s) => ({ ...s, resolve: Effect.succeed({ kind: "signed-out" }) }),
  ],
  [
    "unverified email",
    (s) => ({ ...s, resolve: Effect.succeed({ kind: "unverified" }) }),
  ],
  [
    "no linked customer",
    (s) => ({
      ...s,
      resolve: Effect.succeed({
        kind: "profile-missing",
        session: exportSession,
        reviewMarker: "absent",
      }),
    }),
  ],
  [
    "a review account",
    (s) => ({
      ...s,
      resolve: Effect.succeed({ kind: "review", session: exportSession }),
    }),
  ],
  [
    "a session awaiting deletion",
    (s) => ({
      ...s,
      resolve: Effect.succeed({
        kind: "deletion-pending",
        session: { ...exportSession, deletionRequested: true },
        reviewMarker: "absent",
      }),
    }),
  ],
  [
    "a session that ended after resolution",
    (s) => ({
      ...s,
      session: Effect.fail(
        new CustomerAccountAccessError({ reason: "unauthenticated" })
      ),
    }),
  ],
  [
    "a session of another account",
    (s) => ({
      ...s,
      session: s.session.pipe(
        Effect.map((session) => ({
          ...session,
          accountId: customerAccountIdSchema.make(
            "5b6f31d0-2c1a-4f0e-9a3d-6c7b8e2f1a99"
          ),
        }))
      ),
    }),
  ],
  [
    "a deletion request on the session",
    (s) => ({
      ...s,
      session: Effect.fail(
        new CustomerAccountAccessError({
          reason: "link-required",
          linkReason: "deletion-requested",
        })
      ),
    }),
  ],
  [
    "a removed account",
    (s) => ({ ...s, activity: Effect.succeed({ kind: "missing" }) }),
  ],
  [
    "a pending deletion",
    (s) => ({
      ...s,
      activity: Effect.succeed({
        kind: "active",
        email: testEmailAddress("account-data-export"),
        deletionRequestedAt: new Date("2026-09-01T10:00:00Z"),
      }),
    }),
  ],
];

/**
 * Every source the export service reads, answering from `sources()` at read
 * time and appending each read to `reads`.
 */
export const fakeAccountDataExportSources = (
  sources: () => AccountDataExportSources,
  reads: AccountDataExportRead[]
) => {
  const read =
    <A, E>(
      source: keyof AccountDataExportSources,
      answer: () => Effect.Effect<A, E>
    ) =>
    (input?: string | object) =>
      Effect.suspend(() => {
        reads.push(input === undefined ? { source } : { source, input });
        return answer();
      });
  return Layer.mergeAll(
    Layer.mock(CurrentCustomerAccount, {
      resolve: read("resolve", () => sources().resolve)(),
      requireActive: read("session", () => sources().session)(),
    }),
    Layer.mock(CustomerAccountLinkRepository, {
      findActivityState: read("activity", () => sources().activity),
    }),
    Layer.mock(CustomerDotyposAdapter, {
      readCustomerProfile: read("profile", () =>
        sources().profile.pipe(
          Effect.catchTag("SyntheticSourceFailure", (cause) =>
            Effect.fail(unreadableExportProfile(cause))
          )
        )
      ),
    }),
    Layer.mock(WorkspaceReservationRepository, {
      listForCustomer: read(
        "workspaceReservations",
        () => sources().workspaceReservations
      ),
    }),
    Layer.mock(CustomerBookedReservations, {
      listForCustomer: read(
        "bookedReservations",
        () => sources().bookedReservations
      ),
    }),
    Layer.mock(PaymentAttemptRepository, {
      listForReservations: read("payments", () =>
        sources().payments.pipe(
          Effect.catchTag("SyntheticSourceFailure", (cause) =>
            Effect.fail(unreadableExportQuery(cause))
          )
        )
      ),
    }),
    Layer.mock(LatePaymentRecoveryRepository, {
      listForReservations: read(
        "latePaymentRecoveries",
        () => sources().latePaymentRecoveries
      ),
    }),
    Layer.mock(DiscountApplicationRepository, {
      listForReservations: read(
        "discountApplications",
        () => sources().discountApplications
      ),
    }),
    Layer.mock(InvoiceRepository, {
      listMetadataForCustomer: read("invoices", () => sources().invoices),
      listBoundedForCustomer: read(
        "invoiceDocuments",
        () => sources().invoiceDocuments
      ),
    }),
    Layer.mock(InvoiceCancellationRepository, {
      loadCorrectiveDocument: read(
        "correctiveDocument",
        () => sources().correctiveDocument
      ),
    }),
    Layer.mock(AccountAuthExportRecords, {
      passkeys: read("passkeys", () => sources().passkeys),
      connectedAssistants: read(
        "connectedAssistants",
        () => sources().connectedAssistants
      ),
    }),
    Layer.mock(AnalyticsConsentLedger, {
      listForAccount: read(
        "analyticsConsentDecisions",
        () => sources().analyticsConsentDecisions
      ),
    }),
    Layer.mock(InvoiceEmailDeliveryRepository, {
      listForCustomer: read(
        "invoiceDeliveries",
        () => sources().invoiceDeliveries
      ),
    }),
    Layer.mock(MarketingConsentLedger, {
      find: read("marketingConsent", () => sources().marketingConsent),
      listReplaced: read(
        "replacedMarketingConsents",
        () => sources().replacedMarketingConsents
      ),
    }),
    Layer.mock(LegalEvidenceEventRepository, {
      listForReservations: read(
        "legalEvidenceEvents",
        () => sources().legalEvidenceEvents
      ),
    }),
    Layer.mock(ReservationAccessRepository, {
      listForReservations: read("accessGrants", () => sources().accessGrants),
      listIssuedPinsForReservations: read(
        "issuedPins",
        () => sources().issuedPins
      ),
    }),
    Layer.mock(WithdrawalRepository, {
      listRecordsForAccount: read("withdrawals", () => sources().withdrawals),
    })
  );
};
