import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { getAuthenticatorName } from "@better-auth/passkey";
import {
  type DotyposCustomerId,
  type DotyposReservation,
  type DotyposReservationId,
  DotyposReservationIdSchema,
} from "@deskohub/dotypos";
import { EmailDeliveryIdSchema } from "@deskohub/email";
import {
  AlgoPinSchema,
  IgloohomeDeviceIdSchema,
  IgloohomePinIdSchema,
} from "@deskohub/igloohome";
import {
  NexiOperationIdSchema,
  NexiOrderIdSchema,
  NexiWebhookEventIdSchema,
} from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { AccountAuthExportRecords } from "@deskohub/workspace-backend/features/account/backend/auth/account-auth-export-records";
import { prepareReservationWithdrawal } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawal-contracts";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { accountDataExportManifestPath } from "@deskohub/workspace-domain/features/account/account-data-export-sections";
import { administrationAgentScope } from "@deskohub/workspace-domain/features/account/agent-scopes";
import { normalizedCoworkReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { NodeCrypto } from "@effect/platform-node";
import { eq } from "drizzle-orm";
import { Effect, Layer, Option, Schema } from "effect";
import { unzipSync } from "fflate";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  correctiveDocuments,
  customerMarketingConsents,
  discountApplications,
  invoiceCancellations,
  invoiceEmailDeliveries,
  invoices,
  latePaymentRecoveries,
  legalEvidenceEvents,
  paymentAttempts,
  reservationAccessGrants,
  reservationAccessPins,
  workspaceReservations,
} from "@/db/schema";
import {
  authOauthAccessToken,
  authOauthClient,
  authOauthConsent,
  authOauthRefreshToken,
  authPasskey,
  authUser,
} from "@/db/schema/auth";
import {
  accountingSnapshotKeyIdSchema,
  makeAccountingDocumentSnapshot,
} from "@/features/accounting/accounting-document-snapshot";
import { recordAccountingDocumentSnapshot } from "@/features/accounting/backend/accounting-document-snapshots.test-utils";
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { testAccountingStorage } from "@/features/accounting/backend/accounting-storage.test-utils";
import { InvoiceArchiveRepository } from "@/features/accounting/backend/invoice-archive.repository";
import { InvoiceCancellationRepository } from "@/features/accounting/backend/invoice-cancellation.repository";
import { makeInvoiceCancellationTestKit } from "@/features/accounting/backend/invoice-cancellation.test-utils";
import { InvoiceEmailDeliveryRepository } from "@/features/accounting/backend/invoice-email-delivery.repository";
import { sealedInvoiceDocuments } from "@/features/accounting/backend/invoice-reads";
import { correctiveDocumentNumberSchema } from "@/features/accounting/corrective-document";
import {
  type InvoiceDocument,
  invoiceNumberSchema,
  makeInvoiceDocument,
  makeManualInvoiceDocument,
} from "@/features/accounting/invoice";
import {
  type InvoiceId,
  invoiceIdSchema,
  manualInvoiceInputSchema,
  normalizeManualInvoiceInput,
} from "@/features/accounting/manual-invoice";
import { DiscountApplicationRepository } from "@/features/checkout/backend/repositories/discount-application.repository";
import { LatePaymentRecoveryRepository } from "@/features/checkout/backend/repositories/late-payment-recovery.repository";
import { LegalEvidenceEventRepository } from "@/features/checkout/backend/repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "@/features/checkout/backend/repositories/payment-attempt.repository";
import type { PaymentAttemptId } from "@/features/checkout/checkout-identifiers";
import { buildCoworkReservationQuote } from "@/features/checkout/checkout-quote.test-utils";
import { discountIdSchema } from "@/features/discounts/contracts";
import { AnalyticsConsentLedger } from "@/features/legal/backend/analytics-consent-ledger";
import { MarketingConsentLedger } from "@/features/legal/backend/marketing-consent-ledger";
import { CustomerBookedReservations } from "@/features/reservation/backend/customer-booked-reservations";
import { countedDotyposReservationReads } from "@/features/reservation/backend/reservation-visits.test-utils";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { ReservationAccessRepository } from "@/features/reservation-access/backend/reservation-access.repository";
import type { ReservationAccessGrantId } from "@/features/reservation-access/reservation-access";
import { ReviewAccounts } from "@/features/review-accounts";
import { WithdrawalRepository } from "@/features/withdrawal/backend/withdrawal.repository";
import { extractPdfText } from "@/shared/testing/pdf-text.test-utils";
import {
  syntheticDotyposCustomerId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import type { CustomerAccountId } from "../customer-account";
import {
  type AccountDataExportFailureCode,
  AccountDataExportLimits,
  AccountDataExportService,
} from "./account-data-export.service";
import { CurrentCustomerAccount } from "./current-customer-account";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { CustomerAccountSections } from "./customer-account-sections";
import { CustomerAuthentication } from "./customer-authentication.service";
import { CustomerDotyposAdapter } from "./customer-dotypos-adapter.service";

// Invoice numbers and their yearly sequence are unique across the database,
// so the suite issues its invoices into a database of its own.
const postgres = await createWorkspacePostgresSuiteDatabase(
  "account_data_export"
);
afterAll(() => postgres?.close());

/** Dotypos as the export reads it: one in-memory list, filtered by customer. */
const dotypos = countedDotyposReservationReads([]);

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const database = () => requireTestDatabase(postgres).db;

/**
 * Every value seeded into a column the export must never select: tokens,
 * provider ids and redirect URLs, access codes, device ids, key ids,
 * encrypted bytes, failure codes, and internal JSON.
 */
const sensitiveValues: string[] = [];
const sensitive = (label: string) => {
  const value = `sensitive-${label}-${crypto.randomUUID()}`;
  sensitiveValues.push(value);
  return value;
};
const sensitiveDigits = () => {
  const value = String(100_000_000 + Math.floor(Math.random() * 899_999_999));
  sensitiveValues.push(value);
  return value;
};
const sensitiveKeyId = () => {
  const value = `SENSITIVE_${crypto.randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()}`;
  sensitiveValues.push(value);
  return accountingSnapshotKeyIdSchema.make(value);
};

const sha256Hex = () =>
  crypto.randomUUID().replaceAll("-", "").repeat(2).slice(0, 64);

const at = (instant: string) => Temporal.Instant.from(instant);
const issuedAt = at("2026-08-01T08:07:00Z");
let invoiceSequence = 0;

/** The suite's next invoice number and its place in the yearly sequence. */
const nextInvoiceNumber = () => {
  invoiceSequence += 1;
  return {
    invoiceNumber: invoiceNumberSchema.make(
      `WS-FV-2026-${String(invoiceSequence).padStart(6, "0")}`
    ),
    numberingYear: 2026,
    numberingSequence: invoiceSequence,
  };
};

type SeededCustomer = {
  readonly customerId: DotyposCustomerId;
  readonly accountId: CustomerAccountId;
};

type SeededReservation = {
  readonly id: WorkspaceReservationId;
  readonly dotyposReservationId: DotyposReservationId;
};

/** A verified login linked to a fresh Dotypos customer. */
const seedCustomer = async (label: string): Promise<SeededCustomer> => {
  const customerId = syntheticDotyposCustomerId(`export-${label}`);
  const { accountId } = await run(
    workspaceFixtures(database()).account(`export-${label}`, {
      linkedCustomer: customerId,
      // The label's address can outgrow an email's local part.
      email: testEmailAddress(`export-${crypto.randomUUID()}`),
    })
  );
  return { customerId, accountId };
};

/**
 * A paid, fulfilled Workspace reservation made for `customer`, authored by
 * `author` (the customer's own account by default), that Dotypos also holds
 * for that customer unless `inDotypos` is false.
 */
const seedReservation = async (
  customer: SeededCustomer,
  {
    author = customer.accountId,
    inDotypos = true,
  }: { readonly author?: CustomerAccountId; readonly inDotypos?: boolean } = {}
): Promise<SeededReservation> => {
  const row = await run(
    workspaceFixtures(database()).reservation({
      stage: {
        reservation: "confirmed",
        payment: "paid",
        fulfillment: "fulfilled",
      },
      customer: customer.customerId,
      author,
    })
  );
  if (row.dotyposReservationId === null) {
    throw new Error("Fulfilled reservation fixture has no Dotypos ID");
  }
  const dotyposReservationId = DotyposReservationIdSchema.make(
    row.dotyposReservationId
  );
  if (inDotypos)
    addDotyposReservation(customer.customerId, dotyposReservationId);
  return { id: row.id, dotyposReservationId };
};

const firstStart = at("2026-09-01T07:00:00Z");

/** A reservation Dotypos holds for the customer, without a Workspace record unless one names it. */
const addDotyposReservation = (
  customerId: DotyposCustomerId,
  id: DotyposReservationId = DotyposReservationIdSchema.make(
    `export-desk-${crypto.randomUUID()}`
  )
) => {
  const startsAt = firstStart.add({ hours: dotypos.reservations.size });
  const reservation: DotyposReservation = {
    id,
    _branchId: "branch",
    _cloudId: "cloud",
    _customerId: customerId,
    _tableId: "table",
    startDate: startsAt.toString(),
    endDate: startsAt.add({ hours: 8 }).toString(),
    seats: "1",
    status: "CONFIRMED",
    note: sensitive("dotypos-note"),
  };
  dotypos.reservations.set(id, reservation);
  return id;
};

const seedPayment = async (
  reservationId: WorkspaceReservationId,
  { refunded = false }: { readonly refunded?: boolean } = {}
): Promise<PaymentAttemptId> => {
  const refund = refunded
    ? ({
        refundState: "refunded",
        refundedAmountValue: 5000,
        refundedAt: at("2026-08-03T10:00:00Z"),
      } as const)
    : ({
        refundState: "not_required",
        refundedAmountValue: null,
        refundedAt: null,
      } as const);
  const [row] = await run(
    database()
      .insert(paymentAttempts)
      .values({
        workspaceReservationId: reservationId,
        provider: "nexi",
        providerOrderId: NexiOrderIdSchema.make(sensitive("order")),
        securityToken: sensitive("security-token"),
        providerRedirectUrl: `https://pay.example.test/${sensitive("redirect")}`,
        lastWebhookEventId: NexiWebhookEventIdSchema.make(sensitive("webhook")),
        lastProviderOperationId: NexiOperationIdSchema.make(
          sensitive("operation")
        ),
        lastProviderStatus: sensitive("provider-status"),
        state: "paid",
        amountValue: 45_050,
        amountExponent: 2,
        currency: "CZK",
        ...refund,
      })
      .returning({ id: paymentAttempts.id })
  );
  if (!row) {
    throw new Error("Payment attempt insert returned no row");
  }
  return row.id;
};

const seedLatePaymentRecovery = (
  reservationId: WorkspaceReservationId,
  paymentAttemptId: PaymentAttemptId
) =>
  run(
    database()
      .insert(latePaymentRecoveries)
      .values({
        paymentAttemptId,
        workspaceReservationId: reservationId,
        webhookEventId: NexiWebhookEventIdSchema.make(sensitive("webhook")),
        providerOperationId: NexiOperationIdSchema.make(sensitive("operation")),
        providerStatus: sensitive("provider-status"),
        state: "review_required",
        originalDotyposReservationId: DotyposReservationIdSchema.make(
          `export-original-${crypto.randomUUID()}`
        ),
        failureCode: sensitive("failure-code"),
        verifiedPaidAt: at("2026-08-01T08:04:00Z"),
        completedAt: at("2026-08-01T08:09:00Z"),
      })
  );

const seedDiscountApplication = async (
  reservationId: WorkspaceReservationId,
  paymentAttemptId: PaymentAttemptId,
  sequence: number
) => {
  const publicDiscountId = discountIdSchema.make(
    `export-discount-${crypto.randomUUID()}`
  );
  await run(
    database()
      .insert(discountApplications)
      .values({
        paymentAttemptId,
        workspaceReservationId: reservationId,
        sequence,
        publicDiscountId,
        label: "Synthetic discount",
        // Staff-facing only: the customer's export keeps the guest label.
        staffLabel: sensitive("staff-label"),
        adjustment: { internal: sensitive("adjustment") },
        productIdentity: { internal: sensitive("product-identity") },
        provenance: { internal: sensitive("provenance") },
        subtotalBeforeValue: 50_050,
        subtotalBeforeExponent: 2,
        subtotalBeforeCurrency: "CZK",
        appliedAmountValue: 5000,
        appliedAmountExponent: 2,
        appliedAmountCurrency: "CZK",
        subtotalAfterValue: 45_050,
        subtotalAfterExponent: 2,
        subtotalAfterCurrency: "CZK",
      })
  );
  return publicDiscountId;
};

const seedLegalEvidenceEvent = async (
  reservationId: WorkspaceReservationId | null
) => {
  const documentHash = sha256Hex();
  await run(
    database()
      .insert(legalEvidenceEvents)
      .values({
        workspaceReservationId: reservationId,
        documentKey: "terms",
        documentPath: "/en-US/terms",
        documentHash,
        hashAlgorithm: "sha256",
        accepted: true,
        acceptedAt: at("2026-08-01T08:00:30Z"),
        locale: "en-US",
        source: "reservation_form",
        acknowledgements: { earlyPerformanceConsent: true },
      })
  );
  return documentHash;
};

const seedAccessGrant = async (reservationId: WorkspaceReservationId) => {
  // Issuing it also records its PIN, through the database trigger.
  const [grant] = await run(
    database()
      .insert(reservationAccessGrants)
      .values({
        workspaceReservationId: reservationId,
        deviceId: IgloohomeDeviceIdSchema.make(sensitive("device")),
        state: "issued",
        providerCredentialId: IgloohomePinIdSchema.make(sensitive("pin")),
        accessCode: AlgoPinSchema.make(sensitiveDigits()),
        accessName: sensitive("access-name"),
        accessStartsAt: at("2026-09-01T06:45:00Z"),
        accessEndsAt: at("2026-09-01T15:15:00Z"),
        issuedAt: at("2026-09-01T06:30:00Z"),
      })
      .returning({ id: reservationAccessGrants.id })
  );
  if (!grant) throw new Error("Access grant fixture was not stored");
  return grant.id;
};

/** A PIN of the grant's booking from before it moved from the day before. */
const seedReplacedPin = (grantId: ReservationAccessGrantId) =>
  run(
    database()
      .insert(reservationAccessPins)
      .values({
        grantId,
        deviceId: IgloohomeDeviceIdSchema.make(sensitive("device")),
        providerCredentialId: IgloohomePinIdSchema.make(sensitive("pin")),
        accessName: sensitive("access-name"),
        validFrom: at("2026-08-31T06:00:00Z"),
        validUntil: at("2026-08-31T16:00:00Z"),
        issuedAt: at("2026-08-30T06:30:00Z"),
        retiredAt: at("2026-08-30T09:00:00Z"),
        retirementReason: "booking_moved",
      })
  );

type InvoiceNumber = typeof invoiceNumberSchema.Type;

type SeededInvoiceSource = {
  readonly reservationId: WorkspaceReservationId;
  readonly dotyposReservationId: DotyposReservationId;
  readonly paymentAttemptId: PaymentAttemptId;
};

/** The payment's accounting snapshot of a cowork reservation booked by `name`. */
const sourceSnapshot = (
  customerId: DotyposCustomerId,
  source: SeededInvoiceSource,
  name: string
) => {
  const coworkOrder = { entryTier: "open-space", coffee: false } as const;
  return makeAccountingDocumentSnapshot({
    workspaceReservationId: source.reservationId,
    dotyposReservationId: source.dotyposReservationId,
    dotyposCustomerId: customerId,
    locale: "en-US",
    prepared: {
      kind: "cowork",
      reservation: Schema.decodeUnknownSync(
        normalizedCoworkReservationOrderSchema
      )({
        kind: "cowork",
        ...coworkOrder,
        date: "2026-09-01",
        name,
        email: testEmailAddress("account-data-export-snapshot"),
        phone: "+420 700 000 000",
      }),
      quote: buildCoworkReservationQuote(coworkOrder),
    },
  });
};

/**
 * The payment's source snapshot, sealed under a key the export can't name
 * and holding a name it must never decrypt.
 */
const seedSourceSnapshot = (
  customerId: DotyposCustomerId,
  source: SeededInvoiceSource
) => {
  const snapshot = sourceSnapshot(
    customerId,
    source,
    sensitive("snapshot-name")
  );
  const key = { id: sensitiveKeyId(), secret: sensitive("snapshot-key") };
  const { layer } = requireTestDatabase(postgres);
  return Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
    transaction(
      recordAccountingDocumentSnapshot({
        paymentAttemptId: source.paymentAttemptId,
        snapshot,
      })
    )
  ).pipe(
    Effect.provide(
      Layer.merge(
        layer,
        testAccountingStorage(
          layer,
          Layer.succeed(
            AccountingSnapshotKeyService,
            AccountingSnapshotKeyService.of({
              getActive: Effect.succeed(key),
              getById: () => Effect.succeed(key),
            })
          )
        )
      )
    )
  );
};

/** The administrator who issues manual invoices, never shown in the archive. */
const invoiceIssuer = testEmailAddress("account-data-export-issuer");
sensitiveValues.push(invoiceIssuer);

/**
 * Inserts the invoice row with its document sealed under the active
 * accounting key, as issuance stores it, so the export can render its PDF.
 */
const insertSealedInvoice = (
  row: Omit<typeof invoices.$inferInsert, "keyId" | "encryptedDocument"> & {
    readonly id: InvoiceId;
  },
  document: InvoiceDocument
) => {
  const reference = { type: "invoiceId", id: row.id } as const;
  return run(
    Effect.flatMap(sealedInvoiceDocuments, ({ sealer }) =>
      sealer(reference)
    ).pipe(
      Effect.flatMap(({ seal }) =>
        seal({
          reference,
          value: document,
          insert: (sealed) =>
            database()
              .insert(invoices)
              .values({
                ...row,
                keyId: sealed.keyId,
                encryptedDocument: sealed.ciphertext,
              }),
        })
      ),
      Effect.provide(
        Layer.merge(
          requireTestDatabase(postgres).layer,
          AccountingSnapshotKeyService.Default
        )
      )
    )
  );
};

/**
 * An invoice for the customer with a customer delivery the provider
 * accepted and an internal delivery still processing. With a reservation, the
 * invoice is that reservation's, issued from its payment's accounting
 * snapshot; without one, it is a manual invoice.
 */
const seedInvoice = async (
  customerId: DotyposCustomerId,
  source?: SeededInvoiceSource
) => {
  const numbering = nextInvoiceNumber();
  const { invoiceNumber } = numbering;
  if (source) {
    await run(seedSourceSnapshot(customerId, source));
  }
  const id = invoiceIdSchema.make(crypto.randomUUID());
  const manualInput = Schema.decodeUnknownSync(manualInvoiceInputSchema)({
    invoiceId: id,
    dotyposCustomerId: customerId,
    buyer: {
      kind: "person",
      legalName: "Synthetic Invoice Customer",
      address: {
        line1: "Synthetic 1",
        city: "Praha",
        postalCode: "100 00",
        country: "CZ",
      },
    },
    deliveryEmail: testEmailAddress("account-data-export-invoice"),
    locale: "en-US",
    serviceDate: "2026-08-01",
    payment: { status: "paid", date: "2026-08-01" },
    currency: "CZK",
    lines: [{ description: "Synthetic desk rental", price: "1200.50" }],
    provenance: {
      source: "admin-ui",
      actor: invoiceIssuer,
    },
  });
  const document: InvoiceDocument = source
    ? makeInvoiceDocument({
        source: sourceSnapshot(
          customerId,
          source,
          "Synthetic Reservation Customer"
        ),
        buyer: manualInput.buyer,
        paymentAttemptId: source.paymentAttemptId,
        invoiceNumber,
        issuedAt,
        fulfilledAt: issuedAt,
        paidAt: issuedAt,
      })
    : makeManualInvoiceDocument({
        normalized: await run(normalizeManualInvoiceInput(manualInput)),
        invoiceNumber,
        issuedAt,
      });
  await insertSealedInvoice(
    {
      id,
      workspaceReservationId: source?.reservationId ?? null,
      paymentAttemptId: source?.paymentAttemptId ?? null,
      dotyposCustomerId: customerId,
      ...numbering,
      issuedAt,
    },
    document
  );
  const invoice = { id };
  await run(
    database()
      .insert(invoiceEmailDeliveries)
      .values([
        {
          invoiceId: invoice.id,
          audience: "customer",
          state: "accepted",
          attemptCount: 1,
          providerDeliveryId: EmailDeliveryIdSchema.make(sensitive("delivery")),
          acceptedAt: issuedAt.add({ seconds: 30 }),
        },
        {
          invoiceId: invoice.id,
          audience: "internal",
          state: "processing",
          attemptCount: 1,
        },
      ])
  );
  return invoiceNumber;
};

/** The customer's withdrawal from `reservationId`, owing the whole payment back. */
const seedWithdrawal = (
  customer: SeededCustomer,
  reservationId: WorkspaceReservationId
) => {
  const submittedAt = Temporal.Instant.from("2027-01-02T10:00:00Z");
  const paid = { value: 45_050, exponent: 2, currency: "CZK" } as const;
  return run(
    Effect.gen(function* () {
      const withdrawals = yield* WithdrawalRepository;
      yield* withdrawals.record({
        contract: { kind: "reservation", id: reservationId },
        accountId: customer.accountId,
        locale: "cs-CZ",
        contractLabel: "Office · 10. 1. 2027",
        statementName: sensitive("withdrawal-statement-name"),
        submittedAt,
        periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
        paidAmount: paid,
        refundAmount: paid,
        refundBasis: { kind: "full" },
        prepareContract: prepareReservationWithdrawal(reservationId),
      });
    }).pipe(
      Effect.provide(WithdrawalRepository.Default),
      Effect.provide(requireTestDatabase(postgres).layer)
    )
  );
};

/**
 * Cancels the seeded invoice with its credit note through the real
 * repository, as an administrator would, and hides it from the
 * administration's list. The administrator's email must never reach the
 * archive.
 */
const cancelAndHideSeededInvoice = async (invoiceNumber: InvoiceNumber) => {
  const [invoice] = await run(
    database()
      .select({ id: invoices.id })
      .from(invoices)
      .where(eq(invoices.invoiceNumber, invoiceNumber))
  );
  if (!invoice) {
    throw new Error("Invoice to cancel and archive was not found");
  }
  const testDatabase = requireTestDatabase(postgres);
  const kit = makeInvoiceCancellationTestKit(testDatabase);
  const actor = await kit.makeActor(`export-canceller-${crypto.randomUUID()}`);
  sensitiveValues.push(actor.administrator.email);
  const invoiceId = invoiceIdSchema.make(invoice.id);
  const { record } = await run(
    kit.cancel({ invoiceId, actor, confirmedCustomerNotice: true }).pipe(
      Effect.tap(() =>
        Effect.flatMap(InvoiceArchiveRepository, (archives) =>
          archives.archive({ invoiceId, actor })
        )
      ),
      Effect.provide(
        Layer.mergeAll(
          InvoiceCancellationRepository.Default,
          InvoiceArchiveRepository.Default
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              testDatabase.layer,
              AccountingSnapshotKeyService.Default
            )
          )
        )
      )
    )
  );
  return {
    correctiveDocumentNumber: record.correctiveDocumentNumber,
    cancelledAt: record.cancelledAt,
  };
};

const seedMarketingConsent = async (customerId: DotyposCustomerId) => {
  const documentHash = sha256Hex();
  await run(
    database()
      .insert(customerMarketingConsents)
      .values({
        dotyposCustomerId: customerId,
        documentHash,
        locale: "en-US",
        grantedAt: at("2026-07-01T09:00:00Z"),
        grantSource: "account",
      })
  );
  return documentHash;
};

/** Replaces the customer's consent with one given at `grantedAt`. */
const renewMarketingConsent = (
  customerId: DotyposCustomerId,
  grantedAt: string
) =>
  run(
    database()
      .update(customerMarketingConsents)
      .set({ grantedAt: at(grantedAt) })
      .where(eq(customerMarketingConsents.dotyposCustomerId, customerId))
  );

/** An authenticator the passkey library names: iCloud Keychain. */
const namedAaguid = "fbfc3007-154e-4ecc-8c0b-6e020557d7bd";

/**
 * A passkey of the account, labelled `name`, whose public key and
 * credential id the export must never carry.
 */
const seedPasskey = (
  customer: SeededCustomer,
  passkey: {
    readonly name: string;
    readonly aaguid: string | null;
    readonly createdAt: string;
  }
) =>
  run(
    database()
      .insert(authPasskey)
      .values({
        id: crypto.randomUUID(),
        name: passkey.name,
        publicKey: sensitive("passkey-public-key"),
        userId: customer.accountId,
        credentialID: sensitive("passkey-credential-id"),
        counter: 7,
        deviceType: "multiDevice",
        backedUp: true,
        transports: "internal,hybrid",
        createdAt: new Date(passkey.createdAt),
        aaguid: passkey.aaguid,
      })
  );

/**
 * A registered assistant client with a secret, keys and redirect URL the
 * export must never carry.
 */
const seedAssistantClient = async (client: {
  readonly clientId: string;
  readonly name: string;
  readonly uri: string | null;
}) => {
  const redirectUri = `https://${sensitive("redirect")}.example/callback`;
  await run(
    database()
      .insert(authOauthClient)
      .values({
        id: crypto.randomUUID(),
        clientId: client.clientId,
        clientSecret: sensitive("client-secret"),
        name: client.name,
        uri: client.uri,
        scopes: ["reservations:read", administrationAgentScope],
        redirectUris: [redirectUri],
        jwks: JSON.stringify({ keys: [{ kid: sensitive("jwks") }] }),
        createdAt: new Date("2026-05-01T08:00:00Z"),
        updatedAt: new Date("2026-05-01T08:00:00Z"),
      })
  );
};

/**
 * The account's consent to `clientId` for `scopes`, with the access and
 * refresh tokens it authorized, whose values the export must never carry.
 */
const seedAssistantConsent = async (
  customer: SeededCustomer,
  consent: {
    readonly clientId: string;
    readonly scopes: readonly string[];
    readonly connectedAt: string;
    readonly updatedAt: string;
  }
) => {
  const consentId = crypto.randomUUID();
  const refreshId = crypto.randomUUID();
  const createdAt = new Date(consent.connectedAt);
  const expiresAt = new Date("2027-05-01T08:00:00Z");
  const scopes = [...consent.scopes];
  await run(
    database()
      .insert(authOauthConsent)
      .values({
        id: consentId,
        clientId: consent.clientId,
        userId: customer.accountId,
        scopes,
        createdAt,
        updatedAt: new Date(consent.updatedAt),
      })
  );
  await run(
    database()
      .insert(authOauthRefreshToken)
      .values({
        id: refreshId,
        token: sensitive("refresh-token"),
        clientId: consent.clientId,
        userId: customer.accountId,
        consentId,
        scopes,
        createdAt,
        expiresAt,
      })
  );
  await run(
    database()
      .insert(authOauthAccessToken)
      .values({
        id: crypto.randomUUID(),
        token: sensitive("access-token"),
        clientId: consent.clientId,
        userId: customer.accountId,
        consentId,
        refreshId,
        scopes,
        createdAt,
        expiresAt,
      })
  );
};

/** Copies the account's analytics consent decision, made at `decidedAt`. */
const seedAnalyticsConsentDecision = (
  customer: SeededCustomer,
  decision: {
    readonly decision: "grant" | "withdraw";
    readonly source: "backfill" | "sign_in_mirror" | "app_mirror";
    readonly decidedAt: string;
  }
) => {
  const { layer, databasePool } = requireTestDatabase(postgres);
  return run(
    Effect.flatMap(AnalyticsConsentLedger, (ledger) =>
      ledger.mirror({
        accountId: customer.accountId,
        decision: decision.decision,
        locale: "en-US",
        source: decision.source,
        decidedAt: Option.some(at(decision.decidedAt)),
      })
    ).pipe(
      Effect.provide(
        AnalyticsConsentLedger.Default.pipe(
          Layer.provide(
            Layer.merge(
              layer,
              WorkspaceDatabaseAdvisoryLock.makeLayer(databasePool)
            )
          )
        )
      )
    )
  );
};

/** Saves the account's language preference, as the locale switcher does. */
const saveLocalePreference = (customer: SeededCustomer, locale: "cs-CZ") =>
  run(
    database()
      .update(authUser)
      .set({ locale })
      .where(eq(authUser.id, customer.accountId))
  );

/** The identifiers one reservation's rows in every section carry. */
type SeededReservationRecords = SeededReservation & {
  readonly paymentAttemptId: PaymentAttemptId;
  readonly publicDiscountId: string;
  readonly legalDocumentHash: string;
  readonly invoiceNumber: string;
};

/**
 * A reservation made for `customer` by `author` with a row in every
 * reservation-keyed section and an invoice issued from its payment.
 */
const seedReservationWithEverySection = async (
  customer: SeededCustomer,
  author?: CustomerAccountId
): Promise<SeededReservationRecords> => {
  const reservation = await seedReservation(customer, { author });
  const paymentAttemptId = await seedPayment(reservation.id, {
    refunded: true,
  });
  // An invoice is issued from the reservation's active paid attempt.
  await run(
    database()
      .update(workspaceReservations)
      .set({ activePaymentAttemptId: paymentAttemptId })
      .where(eq(workspaceReservations.id, reservation.id))
  );
  await seedLatePaymentRecovery(reservation.id, paymentAttemptId);
  const publicDiscountId = await seedDiscountApplication(
    reservation.id,
    paymentAttemptId,
    0
  );
  const legalDocumentHash = await seedLegalEvidenceEvent(reservation.id);
  await seedReplacedPin(await seedAccessGrant(reservation.id));
  const invoiceNumber = await seedInvoice(customer.customerId, {
    reservationId: reservation.id,
    dotyposReservationId: reservation.dotyposReservationId,
    paymentAttemptId,
  });
  return {
    ...reservation,
    paymentAttemptId,
    publicDiscountId,
    legalDocumentHash,
    invoiceNumber,
  };
};

const reservationIdentifiers = (reservation: SeededReservationRecords) => [
  reservation.id,
  reservation.dotyposReservationId,
  reservation.paymentAttemptId,
  reservation.publicDiscountId,
  reservation.legalDocumentHash,
  reservation.invoiceNumber,
];

const roomyLimits: AccountDataExportLimits = {
  reservations: 50,
  payments: 50,
  latePaymentRecoveries: 50,
  discountApplications: 50,
  invoices: 50,
  invoiceDeliveries: 50,
  replacedMarketingConsents: 50,
  legalEvidenceEvents: 50,
  accessGrants: 50,
  issuedPins: 50,
  withdrawals: 50,
  passkeys: 50,
  connectedAssistants: 50,
  analyticsConsentDecisions: 50,
  archiveBytes: 14 * 1024 * 1024,
};

const syntheticProfile = {
  firstName: "Ada",
  lastName: "Synthetic",
  phone: null,
  billing: null,
};

/**
 * Authentication whose session is the account's stored Better Auth user,
 * decoded as a sign-in decodes it, so it carries the saved language
 * preference.
 */
const storedUserAuthentication = (accountId: CustomerAccountId) =>
  CustomerAuthentication.fromEnvironment({
    readBetterAuthSecretsRaw: () =>
      "1:test-only-strong-secret-value-9f2c7a41b8e6d530417c",
    readCurrentSession: async () => {
      const [user] = await run(
        database().select().from(authUser).where(eq(authUser.id, accountId))
      );
      return user ? { user } : null;
    },
  });

/**
 * The live export over the suite's database with every owner's real reader.
 * Only the session (the customer's stored account user), the Dotypos profile
 * read, and Dotypos itself (in memory) are faked.
 */
const exportService = (
  customer: SeededCustomer,
  limits: AccountDataExportLimits
) => {
  const { layer, databasePool } = requireTestDatabase(postgres);
  const storage = Layer.mergeAll(
    layer,
    WorkspaceDatabaseAdvisoryLock.makeLayer(databasePool),
    AccountingSnapshotKeyService.Default,
    NodeCrypto.layer
  );
  const owners = Layer.mergeAll(
    CustomerAccountLinkRepository.Default,
    ReviewAccounts.Default,
    WorkspaceReservationRepository.Default,
    CustomerBookedReservations.Provider.pipe(Layer.provide(dotypos.layer)),
    PaymentAttemptRepository.Default,
    LatePaymentRecoveryRepository.Default,
    DiscountApplicationRepository.Default,
    LegalEvidenceEventRepository.Default,
    testAccountingStorage(layer, AccountingSnapshotKeyService.Default),
    InvoiceEmailDeliveryRepository.Default,
    MarketingConsentLedger.Default,
    AnalyticsConsentLedger.Default,
    AccountAuthExportRecords.Default,
    ReservationAccessRepository.Default,
    WithdrawalRepository.Default
  ).pipe(Layer.provideMerge(storage));
  const session = Layer.mergeAll(
    storedUserAuthentication(customer.accountId),
    Layer.mock(CustomerDotyposAdapter, {
      readCustomerProfile: () => Effect.succeed(syntheticProfile),
    })
  );
  return AccountDataExportService.Default.pipe(
    Layer.provide(CurrentCustomerAccount.Default),
    Layer.provide(CustomerAccountSections.Default),
    Layer.provide(
      Layer.mergeAll(
        session,
        owners,
        Layer.succeed(AccountDataExportLimits, limits)
      )
    )
  );
};

const downloadFor = (
  customer: SeededCustomer,
  limits: AccountDataExportLimits = roomyLimits
) =>
  run(
    Effect.flatMap(
      AccountDataExportService,
      (service) => service.download
    ).pipe(Effect.provide(exportService(customer, limits)))
  );

const failureFor = (
  customer: SeededCustomer,
  limits: AccountDataExportLimits
) =>
  run(
    Effect.flatMap(
      AccountDataExportService,
      (service) => service.download
    ).pipe(Effect.flip, Effect.provide(exportService(customer, limits)))
  );

/** One JSON object of a section, keeping every key the archive wrote. */
const ArchiveRow = Schema.Record(Schema.String, Schema.Json);
type ArchiveRow = typeof ArchiveRow.Type;
const ArchiveRows = Schema.Array(ArchiveRow);

/**
 * Each section file's JSON. Excess keys fail the decode, so a section can't
 * carry a field this suite doesn't see.
 */
const ArchiveFiles = {
  "identity.json": ArchiveRow,
  "passkeys.json": ArchiveRows,
  "connected-assistants.json": ArchiveRows,
  "dotypos-profile.json": ArchiveRow,
  "reservation-history.json": ArchiveRows,
  "workspace-reservations.json": ArchiveRows,
  "payments.json": Schema.Struct({
    payments: ArchiveRows,
    latePaymentRecoveries: ArchiveRows,
  }),
  "discount-applications.json": ArchiveRows,
  "invoices.json": Schema.Struct({
    invoices: ArchiveRows,
    customerEmailDeliveries: ArchiveRows,
  }),
  "consents.json": Schema.Struct({
    marketingConsent: Schema.NullOr(ArchiveRow),
    replacedMarketingConsents: ArchiveRows,
    analyticsConsentDecisions: ArchiveRows,
    legalEvidenceEvents: ArchiveRows,
  }),
  "access-grants.json": Schema.Struct({
    accessGrants: ArchiveRows,
    issuedPins: ArchiveRows,
  }),
  "withdrawals.json": ArchiveRows,
};

/** The manifest's version and PDF document list; its other keys are ignored. */
const ArchiveManifest = Schema.Struct({
  schemaVersion: Schema.Number,
  documents: Schema.Array(
    Schema.Struct({ path: Schema.String, description: Schema.String })
  ),
});

/**
 * The archive's sections as JSON, its manifest and entries, and all its
 * text: every entry's bytes as text, and what each PDF shows, since a PDF's
 * body is compressed.
 */
const archiveFor = async (
  customer: SeededCustomer,
  limits: AccountDataExportLimits = roomyLimits
) => {
  const { bytes } = await downloadFor(customer, limits);
  const files = unzipSync(bytes);
  const decoder = new TextDecoder();
  const text = (path: string) => decoder.decode(files[path]);
  const section = <Path extends keyof typeof ArchiveFiles>(path: Path) =>
    Schema.decodeUnknownSync(Schema.fromJsonString(ArchiveFiles[path]), {
      onExcessProperty: "error",
    })(text(path));
  const payments = section("payments.json");
  const invoiceSection = section("invoices.json");
  const consents = section("consents.json");
  const doorAccess = section("access-grants.json");
  return {
    text: [
      ...Object.keys(files).map(text),
      ...(await Promise.all(
        Object.entries(files)
          .filter(([path]) => path.endsWith(".pdf"))
          .map(async ([, bytes]) => (await extractPdfText(bytes)).text)
      )),
    ].join("\n"),
    entries: Object.keys(files),
    entry: (path: string) => files[path],
    manifest: Schema.decodeUnknownSync(Schema.fromJsonString(ArchiveManifest))(
      text(accountDataExportManifestPath)
    ),
    identity: section("identity.json"),
    passkeys: section("passkeys.json"),
    connectedAssistants: section("connected-assistants.json"),
    profile: section("dotypos-profile.json"),
    reservationHistory: section("reservation-history.json"),
    workspaceReservations: section("workspace-reservations.json"),
    payments: payments.payments,
    latePaymentRecoveries: payments.latePaymentRecoveries,
    discountApplications: section("discount-applications.json"),
    invoices: invoiceSection.invoices,
    invoiceDeliveries: invoiceSection.customerEmailDeliveries,
    marketingConsent: consents.marketingConsent,
    replacedMarketingConsents: consents.replacedMarketingConsents,
    analyticsConsentDecisions: consents.analyticsConsentDecisions,
    legalEvidenceEvents: consents.legalEvidenceEvents,
    accessGrants: doorAccess.accessGrants,
    issuedPins: doorAccess.issuedPins,
    withdrawals: section("withdrawals.json"),
  };
};

type Archive = Awaited<ReturnType<typeof archiveFor>>;

/** A JSON object's keys in order; anything but an object fails the test. */
const keysOf = (value: Schema.Json | undefined) =>
  Object.keys(Schema.decodeUnknownSync(ArchiveRow)(value)).sort();
const valuesOf = (list: readonly ArchiveRow[], key: string) =>
  list.map((row) => row[key]).sort();
const moneyKeys = ["currency", "exponent", "value"];

describe.skipIf(!postgres)("account data export over Postgres", () => {
  describe("two customers with rows in every section", () => {
    let a: SeededCustomer;
    let b: SeededCustomer;
    let aReservations: readonly [
      SeededReservationRecords,
      SeededReservationRecords,
    ];
    let bReservation: SeededReservationRecords;
    /** Made for customer B by customer A's account. */
    let authoredForB: SeededReservationRecords;
    let aDeskReservation: DotyposReservationId;
    let aInvoiceNumbers: string[];
    let bInvoiceNumbers: string[];
    let aCancelledInvoice: {
      readonly invoiceNumber: string;
      readonly correctiveDocumentNumber: string;
      readonly cancelledAt: Temporal.Instant;
    };
    let bIdentifiers: string[];
    let unattributedDocumentHash: string;
    const sharedAssistant = "https://assistant.example/client-metadata.json";
    const aAdministrationAssistant = `export-a-assistant-${crypto.randomUUID()}`;
    const bAssistant = `export-b-assistant-${crypto.randomUUID()}`;
    let aArchive: Archive;
    let bArchive: Archive;

    beforeAll(async () => {
      if (!postgres) return;
      a = await seedCustomer("a");
      b = await seedCustomer("b");
      aReservations = [
        await seedReservationWithEverySection(a),
        await seedReservationWithEverySection(a),
      ];
      bReservation = await seedReservationWithEverySection(b);
      authoredForB = await seedReservationWithEverySection(b, a.accountId);
      aDeskReservation = addDotyposReservation(a.customerId);
      const bDeskReservation = addDotyposReservation(b.customerId);
      const aStandaloneInvoice = await seedInvoice(a.customerId);
      const bStandaloneInvoice = await seedInvoice(b.customerId);
      aCancelledInvoice = {
        invoiceNumber: aStandaloneInvoice,
        ...(await cancelAndHideSeededInvoice(aStandaloneInvoice)),
      };
      await seedMarketingConsent(a.customerId);
      await renewMarketingConsent(a.customerId, "2026-07-02T09:00:00Z");
      await seedWithdrawal(a, aReservations[0].id);
      await seedWithdrawal(b, bReservation.id);
      const bConsentHash = await seedMarketingConsent(b.customerId);
      await renewMarketingConsent(b.customerId, "2026-07-02T09:00:00Z");
      await saveLocalePreference(a, "cs-CZ");
      // Seeded newest first, so the export's oldest-first order shows.
      await seedPasskey(a, {
        name: "export-a security key",
        aaguid: null,
        createdAt: "2026-04-02T08:00:00Z",
      });
      await seedPasskey(a, {
        name: "export-a laptop",
        aaguid: namedAaguid,
        createdAt: "2026-04-01T08:00:00Z",
      });
      await seedPasskey(b, {
        name: "export-b phone",
        aaguid: null,
        createdAt: "2026-04-03T08:00:00Z",
      });
      await seedAssistantClient({
        clientId: sharedAssistant,
        name: "Synthetic Assistant",
        uri: null,
      });
      await seedAssistantClient({
        clientId: aAdministrationAssistant,
        name: "Synthetic Administration Agent",
        uri: "https://administration-agent.example/about",
      });
      await seedAssistantClient({
        clientId: bAssistant,
        name: "Synthetic B Agent",
        uri: null,
      });
      // Seeded newest first, so the export's oldest-first order shows.
      await seedAssistantConsent(a, {
        clientId: aAdministrationAssistant,
        scopes: ["reservations:read", administrationAgentScope],
        connectedAt: "2026-05-04T08:00:00Z",
        updatedAt: "2026-05-04T08:00:00Z",
      });
      await seedAssistantConsent(a, {
        clientId: sharedAssistant,
        scopes: ["openid", "reservations:read", "offline_access"],
        connectedAt: "2026-05-02T08:00:00Z",
        updatedAt: "2026-05-03T08:00:00Z",
      });
      await seedAssistantConsent(b, {
        clientId: sharedAssistant,
        scopes: ["offerings:read"],
        connectedAt: "2026-05-05T08:00:00Z",
        updatedAt: "2026-05-05T08:00:00Z",
      });
      await seedAssistantConsent(b, {
        clientId: bAssistant,
        scopes: ["reservations:create"],
        connectedAt: "2026-05-06T08:00:00Z",
        updatedAt: "2026-05-06T08:00:00Z",
      });
      await seedAnalyticsConsentDecision(a, {
        decision: "grant",
        source: "backfill",
        decidedAt: "2026-06-01T10:00:00Z",
      });
      await seedAnalyticsConsentDecision(a, {
        decision: "withdraw",
        source: "sign_in_mirror",
        decidedAt: "2026-06-02T10:00:00Z",
      });
      await seedAnalyticsConsentDecision(b, {
        decision: "grant",
        source: "app_mirror",
        decidedAt: "2026-06-03T10:00:00Z",
      });
      unattributedDocumentHash = await seedLegalEvidenceEvent(null);
      aInvoiceNumbers = [
        ...aReservations.map(({ invoiceNumber }) => invoiceNumber),
        aStandaloneInvoice,
      ];
      bInvoiceNumbers = [
        bReservation.invoiceNumber,
        authoredForB.invoiceNumber,
        bStandaloneInvoice,
      ];
      bIdentifiers = [
        b.accountId,
        b.customerId,
        ...reservationIdentifiers(bReservation),
        ...reservationIdentifiers(authoredForB),
        bDeskReservation,
        bStandaloneInvoice,
        bConsentHash,
        bAssistant,
        "export-b phone",
        "2026-06-03T10:00:00Z",
      ];
      aArchive = await archiveFor(a);
      bArchive = await archiveFor(b);
    });

    test("holds none of another customer's rows", () => {
      expect(bIdentifiers.filter((id) => aArchive.text.includes(id))).toEqual(
        []
      );
      expect(aArchive.identity.accountId).toBe(a.accountId);
      expect(valuesOf(aArchive.workspaceReservations, "id")).toEqual(
        aReservations.map(({ id }) => id).sort()
      );
      expect(
        valuesOf(aArchive.reservationHistory, "dotyposReservationId")
      ).toEqual(
        [
          ...aReservations.map(
            ({ dotyposReservationId }) => dotyposReservationId
          ),
          aDeskReservation,
        ].sort()
      );
      const aReservationIds = aReservations.map(({ id }) => id).sort();
      for (const section of [
        aArchive.payments,
        aArchive.latePaymentRecoveries,
        aArchive.discountApplications,
        aArchive.legalEvidenceEvents,
        aArchive.accessGrants,
      ]) {
        expect(valuesOf(section, "workspaceReservationId")).toEqual(
          aReservationIds
        );
      }
      expect(valuesOf(aArchive.invoices, "invoiceNumber")).toEqual(
        [...aInvoiceNumbers].sort()
      );
      expect(aArchive.marketingConsent).not.toBeNull();
      expect(valuesOf(aArchive.replacedMarketingConsents, "grantedAt")).toEqual(
        ["2026-07-01T09:00:00Z"]
      );
      const aIdentifiers = aReservations.flatMap(reservationIdentifiers);
      expect(aIdentifiers.filter((id) => bArchive.text.includes(id))).toEqual(
        []
      );
    });

    test("leaves a reservation the account made for another customer to that customer", () => {
      expect(
        reservationIdentifiers(authoredForB).filter((id) =>
          aArchive.text.includes(id)
        )
      ).toEqual([]);
      const bReservationIds = [bReservation.id, authoredForB.id].sort();
      expect(valuesOf(bArchive.workspaceReservations, "id")).toEqual(
        bReservationIds
      );
      for (const section of [
        bArchive.payments,
        bArchive.latePaymentRecoveries,
        bArchive.discountApplications,
        bArchive.legalEvidenceEvents,
        bArchive.accessGrants,
      ]) {
        expect(valuesOf(section, "workspaceReservationId")).toEqual(
          bReservationIds
        );
      }
      expect(
        valuesOf(bArchive.reservationHistory, "dotyposReservationId")
      ).toContain(authoredForB.dotyposReservationId);
      expect(valuesOf(bArchive.invoices, "invoiceNumber")).toContain(
        authoredForB.invoiceNumber
      );
    });

    test("lists only deliveries to the customer", () => {
      expect(valuesOf(aArchive.invoiceDeliveries, "invoiceNumber")).toEqual(
        [...aInvoiceNumbers].sort()
      );
      expect(valuesOf(aArchive.invoiceDeliveries, "state")).toEqual(
        aInvoiceNumbers.map(() => "accepted")
      );
    });

    test("leaves out legal evidence attributed to no reservation", () => {
      expect(aArchive.text.includes(unattributedDocumentHash)).toBe(false);
      expect(bArchive.text.includes(unattributedDocumentHash)).toBe(false);
      expect(valuesOf(aArchive.legalEvidenceEvents, "documentHash")).toEqual(
        aReservations.map(({ legalDocumentHash }) => legalDocumentHash).sort()
      );
    });

    test("lists the account's own withdrawals with their contract, submission, refund and status", () => {
      expect(aArchive.withdrawals).toEqual([
        {
          contractKind: "reservation",
          contractId: aReservations[0].id,
          contractLabel: "Office · 10. 1. 2027",
          submittedAt: "2027-01-02T10:00:00Z",
          paidAmount: { value: 45_050, exponent: 2, currency: "CZK" },
          refundAmount: { value: 45_050, exponent: 2, currency: "CZK" },
          status: "processing",
        },
      ]);
      expect(valuesOf(bArchive.withdrawals, "contractId")).toEqual([
        bReservation.id,
      ]);
    });

    test("projects each section to its allowlisted fields only", () => {
      expect(keysOf(aArchive.identity)).toEqual([
        "accountCreatedAt",
        "accountId",
        "accountUpdatedAt",
        "deletionRequested",
        "displayName",
        "email",
        "emailVerified",
        "localePreference",
      ]);
      expect(keysOf(aArchive.profile)).toEqual([
        "billing",
        "firstName",
        "lastName",
        "phone",
      ]);
      const sectionKeys = (list: readonly ArchiveRow[]) => [
        ...new Set(list.map((row) => keysOf(row).join(","))),
      ];
      expect(sectionKeys(aArchive.workspaceReservations)).toEqual([
        [
          "dotyposReservationId",
          "fulfilledAt",
          "fulfillmentState",
          "id",
          "locale",
          "paidAt",
          "paymentState",
          "product",
          "reservationCancelledAt",
          "reservationConfirmedAt",
          "reservationCreatedAt",
          "reservationPurpose",
          "reservationState",
        ].join(","),
      ]);
      expect(sectionKeys(aArchive.reservationHistory)).toEqual([
        [
          "dotyposReservationId",
          "heldFrom",
          "heldUntil",
          "product",
          "seats",
          "status",
        ].join(","),
      ]);
      expect(sectionKeys(aArchive.payments)).toEqual([
        [
          "amount",
          "createdAt",
          "provider",
          "refundState",
          "refundedAmount",
          "refundedAt",
          "state",
          "updatedAt",
          "workspaceReservationId",
        ].join(","),
      ]);
      for (const payment of aArchive.payments) {
        expect(keysOf(payment.amount)).toEqual(moneyKeys);
        expect(keysOf(payment.refundedAmount)).toEqual(moneyKeys);
      }
      expect(aArchive.payments[0]).toMatchObject({
        provider: "nexi",
        state: "paid",
        refundState: "refunded",
        amount: { value: 45_050, exponent: 2, currency: "CZK" },
        refundedAmount: { value: 5000, exponent: 2, currency: "CZK" },
      });
      expect(sectionKeys(aArchive.latePaymentRecoveries)).toEqual([
        [
          "completedAt",
          "state",
          "verifiedPaidAt",
          "workspaceReservationId",
        ].join(","),
      ]);
      expect(sectionKeys(aArchive.discountApplications)).toEqual([
        [
          "appliedAmount",
          "createdAt",
          "label",
          "publicDiscountId",
          "sequence",
          "subtotalAfter",
          "subtotalBefore",
          "workspaceReservationId",
        ].join(","),
      ]);
      for (const discount of aArchive.discountApplications) {
        for (const amount of [
          "subtotalBefore",
          "appliedAmount",
          "subtotalAfter",
        ])
          expect(keysOf(discount[amount])).toEqual(moneyKeys);
      }
      expect(sectionKeys(aArchive.invoices)).toEqual([
        [
          "archivedAt",
          "cancellation",
          "documentSnapshotRecordedAt",
          "invoiceNumber",
          "issuedAt",
          "numberingSequence",
          "numberingYear",
          "partialCredits",
          "paymentAttemptId",
          "workspaceReservationId",
        ].join(","),
      ]);
      expect(
        aArchive.invoices.filter(
          ({ documentSnapshotRecordedAt }) =>
            documentSnapshotRecordedAt !== null
        )
      ).toHaveLength(aReservations.length);
      expect(
        aArchive.invoices
          .map(({ invoiceNumber, cancellation, archivedAt }) => [
            invoiceNumber,
            cancellation,
            archivedAt === null,
          ])
          .toSorted(([left], [right]) =>
            String(left).localeCompare(String(right))
          )
      ).toEqual(
        aInvoiceNumbers.toSorted().map((invoiceNumber) =>
          invoiceNumber === aCancelledInvoice.invoiceNumber
            ? [
                invoiceNumber,
                {
                  cancelledAt: aCancelledInvoice.cancelledAt.toString(),
                  cause: "invoice_cancellation",
                  correctiveDocumentNumber:
                    aCancelledInvoice.correctiveDocumentNumber,
                },
                false,
              ]
            : [invoiceNumber, null, true]
        )
      );
      expect(sectionKeys(aArchive.invoiceDeliveries)).toEqual([
        ["acceptedAt", "createdAt", "invoiceNumber", "state"].join(","),
      ]);
      expect(sectionKeys(aArchive.passkeys)).toEqual([
        ["createdAt", "name", "provider"].join(","),
      ]);
      expect(sectionKeys(aArchive.connectedAssistants)).toEqual([
        [
          "administration",
          "clientId",
          "connectedAt",
          "host",
          "name",
          "scopes",
          "updatedAt",
        ].join(","),
      ]);
      expect(sectionKeys(aArchive.analyticsConsentDecisions)).toEqual([
        ["decidedAt", "decision", "documentHash", "locale", "source"].join(","),
      ]);
      expect(keysOf(aArchive.marketingConsent)).toEqual([
        "documentHash",
        "grantSource",
        "grantedAt",
        "locale",
        "withdrawnAt",
      ]);
      expect(sectionKeys(aArchive.replacedMarketingConsents)).toEqual([
        [
          "documentHash",
          "grantSource",
          "grantedAt",
          "locale",
          "replacedAt",
          "withdrawnAt",
        ].join(","),
      ]);
      expect(sectionKeys(aArchive.legalEvidenceEvents)).toEqual([
        [
          "accepted",
          "acceptedAt",
          "documentHash",
          "documentKey",
          "documentPath",
          "earlyPerformanceConsent",
          "hashAlgorithm",
          "locale",
          "source",
          "workspaceReservationId",
        ].join(","),
      ]);
      expect(
        valuesOf(aArchive.legalEvidenceEvents, "earlyPerformanceConsent")
      ).toEqual(aReservations.map(() => true));
      expect(sectionKeys(aArchive.accessGrants)).toEqual([
        [
          "accessEndsAt",
          "accessStartsAt",
          "issuedAt",
          "scheduledAccessStartsAt",
          "state",
          "workspaceReservationId",
        ].join(","),
      ]);
      expect(sectionKeys(aArchive.issuedPins)).toEqual([
        [
          "issuedAt",
          "retiredAt",
          "retirementReason",
          "validFrom",
          "validUntil",
          "workspaceReservationId",
        ].join(","),
      ]);
      expect(
        sensitiveValues.filter(
          (value) =>
            aArchive.text.includes(value) || bArchive.text.includes(value)
        )
      ).toEqual([]);
    });

    test("lists the hours of every PIN given, also of one a move replaced", () => {
      for (const [archive, reservations] of [
        [aArchive, aReservations],
        [bArchive, [bReservation, authoredForB]],
      ] as const) {
        for (const { id } of reservations) {
          expect(
            archive.issuedPins.filter(
              (pin) => pin.workspaceReservationId === id
            )
          ).toEqual([
            {
              workspaceReservationId: id,
              validFrom: "2026-08-31T06:00:00Z",
              validUntil: "2026-08-31T16:00:00Z",
              issuedAt: "2026-08-30T06:30:00Z",
              retiredAt: "2026-08-30T09:00:00Z",
              retirementReason: "booking_moved",
            },
            {
              workspaceReservationId: id,
              validFrom: "2026-09-01T06:00:00Z",
              validUntil: "2026-09-01T16:00:00Z",
              issuedAt: "2026-09-01T06:30:00Z",
              retiredAt: null,
              retirementReason: null,
            },
          ]);
        }
        expect(archive.issuedPins).toHaveLength(reservations.length * 2);
      }
    });

    test("carries the PDF of each of the customer's own invoices, then of each credit note, each listed in the manifest", async () => {
      expect(aArchive.manifest.schemaVersion).toBe(7);
      const documentPaths = (archive: Archive) =>
        archive.manifest.documents.map(({ path }) => path);
      const invoicePaths = (numbers: readonly string[]) =>
        numbers.map((number) => `invoices/${number}.pdf`);
      const aPaths = documentPaths(aArchive);
      const aCreditNote = `corrective-documents/${aCancelledInvoice.correctiveDocumentNumber}.pdf`;
      expect(aPaths.toSorted()).toEqual(
        [...invoicePaths(aInvoiceNumbers), aCreditNote].toSorted()
      );
      expect(aPaths.at(-1)).toBe(aCreditNote);
      expect(documentPaths(bArchive).toSorted()).toEqual(
        invoicePaths(bInvoiceNumbers).toSorted()
      );
      const otherNumbers = new Map([
        [aArchive, bInvoiceNumbers],
        [
          bArchive,
          [...aInvoiceNumbers, aCancelledInvoice.correctiveDocumentNumber],
        ],
      ]);
      for (const [archive, others] of otherNumbers) {
        const paths = documentPaths(archive);
        expect(
          archive.entries.filter((entry) => entry.endsWith(".pdf")).toSorted()
        ).toEqual(paths.toSorted());
        for (const path of paths) {
          const bytes = archive.entry(path);
          if (!bytes) throw new Error(`The archive has no ${path}`);
          expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe("%PDF");
          const { text } = await extractPdfText(bytes);
          const number = path.slice(path.indexOf("/") + 1, -".pdf".length);
          expect(text).toContain(number);
          expect(others.filter((other) => text.includes(other))).toEqual([]);
        }
      }
    });

    test("carries the account's saved language preference, and null without one", () => {
      expect(aArchive.identity.localePreference).toBe("cs-CZ");
      expect(bArchive.identity.localePreference).toBeNull();
    });

    test("lists the account's own passkeys by label, provider and date only", () => {
      const provider = getAuthenticatorName(namedAaguid);
      expect(provider).toBeString();
      expect(aArchive.passkeys).toEqual([
        {
          name: "export-a laptop",
          provider: provider ?? null,
          createdAt: "2026-04-01T08:00:00.000Z",
        },
        {
          name: "export-a security key",
          provider: null,
          createdAt: "2026-04-02T08:00:00.000Z",
        },
      ]);
      expect(bArchive.passkeys).toEqual([
        {
          name: "export-b phone",
          provider: null,
          createdAt: "2026-04-03T08:00:00.000Z",
        },
      ]);
    });

    test("lists the account's own connected assistants with the permissions it granted", () => {
      expect(aArchive.connectedAssistants).toEqual([
        {
          clientId: sharedAssistant,
          name: "Synthetic Assistant",
          host: "assistant.example",
          scopes: ["reservations:read", "offline_access"],
          administration: false,
          connectedAt: "2026-05-02T08:00:00.000Z",
          updatedAt: "2026-05-03T08:00:00.000Z",
        },
        {
          clientId: aAdministrationAssistant,
          name: "Synthetic Administration Agent",
          host: "administration-agent.example",
          scopes: ["reservations:read"],
          administration: true,
          connectedAt: "2026-05-04T08:00:00.000Z",
          updatedAt: "2026-05-04T08:00:00.000Z",
        },
      ]);
      expect(bArchive.connectedAssistants).toEqual([
        {
          clientId: sharedAssistant,
          name: "Synthetic Assistant",
          host: "assistant.example",
          scopes: ["offerings:read"],
          administration: false,
          connectedAt: "2026-05-05T08:00:00.000Z",
          updatedAt: "2026-05-05T08:00:00.000Z",
        },
        {
          clientId: bAssistant,
          name: "Synthetic B Agent",
          host: null,
          scopes: ["reservations:create"],
          administration: false,
          connectedAt: "2026-05-06T08:00:00.000Z",
          updatedAt: "2026-05-06T08:00:00.000Z",
        },
      ]);
    });

    test("lists the account's own analytics consent decisions with where each was made", () => {
      const decisions = (archive: Archive) =>
        archive.analyticsConsentDecisions.map(
          ({ decision, source, locale, decidedAt }) => ({
            decision,
            source,
            locale,
            decidedAt,
          })
        );
      expect(decisions(aArchive)).toEqual([
        {
          decision: "grant",
          source: "backfill",
          locale: "en-US",
          decidedAt: "2026-06-01T10:00:00Z",
        },
        {
          decision: "withdraw",
          source: "sign_in_mirror",
          locale: "en-US",
          decidedAt: "2026-06-02T10:00:00Z",
        },
      ]);
      expect(decisions(bArchive)).toEqual([
        {
          decision: "grant",
          source: "app_mirror",
          locale: "en-US",
          decidedAt: "2026-06-03T10:00:00Z",
        },
      ]);
    });

    test("gives a Dotypos reservation the product of its Workspace record, and none without one", () => {
      for (const reservation of aReservations) {
        const history = aArchive.reservationHistory.find(
          ({ dotyposReservationId }) =>
            dotyposReservationId === reservation.dotyposReservationId
        );
        const workspace = aArchive.workspaceReservations.find(
          ({ id }) => id === reservation.id
        );
        expect(history?.product).toEqual({
          kind: "cowork",
          entryTier: "basic",
          coffee: false,
        });
        expect(history?.product).toEqual(workspace?.product);
      }
      const desk = aArchive.reservationHistory.find(
        ({ dotyposReservationId }) => dotyposReservationId === aDeskReservation
      );
      expect(desk).toBeDefined();
      expect(desk?.product).toBeNull();
    });
  });

  /** The id of the seeded invoice numbered `invoiceNumber`. */
  const invoiceIdOf = async (invoiceNumber: InvoiceNumber) => {
    const [invoice] = await run(
      database()
        .select({ id: invoices.id })
        .from(invoices)
        .where(eq(invoices.invoiceNumber, invoiceNumber))
    );
    if (!invoice) throw new Error("Seeded invoice was not found");
    return invoiceIdSchema.make(invoice.id);
  };

  let unopenableCreditNotes = 0;

  /**
   * Documents the export can't open: sealed under a key it can't name, as
   * after a lost key or a corrupted row.
   */
  const unopenableDocuments: readonly (readonly [
    string,
    (customer: SeededCustomer) => Promise<unknown>,
  ])[] = [
    [
      "an invoice whose document can't be opened",
      (customer) =>
        run(
          database()
            .insert(invoices)
            .values({
              dotyposCustomerId: customer.customerId,
              ...nextInvoiceNumber(),
              keyId: sensitiveKeyId(),
              encryptedDocument: Buffer.from(sensitive("document")),
              issuedAt,
            })
        ),
    ],
    [
      "a cancelled invoice whose credit note can't be opened",
      async (customer) => {
        const invoiceId = await invoiceIdOf(
          await seedInvoice(customer.customerId)
        );
        const cancelledAt = issuedAt.add({ hours: 2 });
        await run(
          database()
            .insert(invoiceCancellations)
            .values({
              invoiceId,
              cancelledAt,
              cause: "invoice_cancellation",
              actorAccountId: null,
              actorAccountEmail: sensitive("administrator"),
              source: "admin-ui",
            })
        );
        unopenableCreditNotes += 1;
        const sequence = 900_000 + unopenableCreditNotes;
        await run(
          database()
            .insert(correctiveDocuments)
            .values({
              cancelledInvoiceId: invoiceId,
              documentNumber: correctiveDocumentNumberSchema.make(
                `WS-OD-2026-${sequence}`
              ),
              numberingYear: 2026,
              numberingSequence: sequence,
              keyId: sensitiveKeyId(),
              encryptedDocument: Buffer.from(sensitive("corrective-document")),
              issuedAt: cancelledAt,
            })
        );
      },
    ],
  ];

  test.each(unopenableDocuments)(
    "fails the invoice documents for %s",
    async (_, seed) => {
      const customer = await seedCustomer(`unopenable-${crypto.randomUUID()}`);
      await seed(customer);
      expect(await failureFor(customer, roomyLimits)).toMatchObject({
        _tag: "AccountDataExportLoadError",
        code: "invoice-documents",
        kind: "unreadable",
      });
    }
  );

  test("leaves out a first refusal the customer replaced with a consent", async () => {
    const customer = await seedCustomer("refused-first");
    const refusedAt = at("2026-07-01T09:00:00Z");
    await run(
      database().insert(customerMarketingConsents).values({
        dotyposCustomerId: customer.customerId,
        documentHash: sha256Hex(),
        locale: "en-US",
        grantedAt: refusedAt,
        withdrawnAt: refusedAt,
      })
    );
    await run(
      database()
        .update(customerMarketingConsents)
        .set({
          grantedAt: at("2026-07-02T09:00:00Z"),
          withdrawnAt: null,
          grantSource: "account",
        })
        .where(
          eq(customerMarketingConsents.dotyposCustomerId, customer.customerId)
        )
    );

    const archive = await archiveFor(customer);

    expect(archive.marketingConsent).not.toBeNull();
    expect(archive.replacedMarketingConsents).toEqual([]);
  });

  describe("the archive byte budget", () => {
    let customer: SeededCustomer;
    /** The bytes of the customer's PDFs in an export within the budget. */
    let documentBytes: number;

    beforeAll(async () => {
      if (!postgres) return;
      customer = await seedCustomer(`budget-${crypto.randomUUID()}`);
      await seedInvoice(customer.customerId);
      await seedInvoice(customer.customerId);
      const archive = await archiveFor(customer);
      documentBytes = archive.manifest.documents
        .map(({ path }) => archive.entry(path)?.byteLength ?? 0)
        .reduce((total, bytes) => total + bytes, 0);
    });

    test("stops rendering the PDFs once they outgrow it", async () => {
      expect(
        await failureFor(customer, {
          ...roomyLimits,
          archiveBytes: documentBytes - 1,
        })
      ).toMatchObject({
        _tag: "AccountDataExportLoadError",
        code: "invoice-documents",
        kind: "over-limit",
      });
    });

    test("fails the archive when the PDFs fit but the sections push it over", async () => {
      expect(
        await failureFor(customer, {
          ...roomyLimits,
          archiveBytes: documentBytes,
        })
      ).toMatchObject({
        _tag: "AccountDataExportLoadError",
        code: "archive",
        kind: "over-limit",
      });
    });
  });

  type BoundedRead = {
    readonly code: AccountDataExportFailureCode;
    readonly limit: keyof AccountDataExportLimits;
    /**
     * Adds the customer's `index`th row of the section; a reservation-keyed
     * row goes to `reservationFor(index)`, alternating between two.
     */
    readonly add: (
      customer: SeededCustomer,
      reservationFor: (index: number) => WorkspaceReservationId,
      index: number
    ) => Promise<unknown>;
    readonly rows: (archive: Archive) => readonly unknown[];
    /** Entries the archive holds one of for each counted row, if any. */
    readonly pairedRows?: (archive: Archive) => readonly unknown[];
  };

  /** Payment attempts per reservation, created on first use. */
  const attempts = new Map<WorkspaceReservationId, PaymentAttemptId>();
  const attemptFor = async (reservationId: WorkspaceReservationId) => {
    const existing = attempts.get(reservationId);
    if (existing) return existing;
    const created = await seedPayment(reservationId);
    attempts.set(reservationId, created);
    return created;
  };

  let movedGrantId: ReservationAccessGrantId;
  const boundedReads: readonly BoundedRead[] = [
    {
      code: "reservations.workspace",
      limit: "reservations",
      add: (customer) =>
        run(
          workspaceFixtures(database()).reservation({
            stage: { reservation: "confirmed" },
            customer: customer.customerId,
            author: customer.accountId,
          })
        ),
      rows: (archive) => archive.workspaceReservations,
    },
    {
      code: "reservations.dotypos",
      limit: "reservations",
      add: async (customer) => addDotyposReservation(customer.customerId),
      rows: (archive) => archive.reservationHistory,
    },
    {
      code: "payments",
      limit: "payments",
      add: (_, reservationFor, index) => seedPayment(reservationFor(index)),
      rows: (archive) => archive.payments,
    },
    {
      code: "late-payment-recoveries",
      limit: "latePaymentRecoveries",
      add: async (_, reservationFor, index) => {
        const id = reservationFor(index);
        await seedLatePaymentRecovery(id, await seedPayment(id));
      },
      rows: (archive) => archive.latePaymentRecoveries,
    },
    {
      code: "discount-applications",
      limit: "discountApplications",
      add: async (_, reservationFor, index) => {
        const id = reservationFor(index);
        await seedDiscountApplication(id, await attemptFor(id), index);
      },
      rows: (archive) => archive.discountApplications,
    },
    {
      code: "invoices",
      limit: "invoices",
      add: (customer) => seedInvoice(customer.customerId),
      rows: (archive) => archive.invoices,
      // Each invoice also brings its PDF, read under the same bound.
      pairedRows: (archive) => archive.manifest.documents,
    },
    {
      // Each invoice also has an internal delivery, which the bound ignores.
      code: "invoice-deliveries",
      limit: "invoiceDeliveries",
      add: (customer) => seedInvoice(customer.customerId),
      rows: (archive) => archive.invoiceDeliveries,
    },
    {
      // Each grant after the first replaces the one before it.
      code: "marketing-consent",
      limit: "replacedMarketingConsents",
      add: async (customer, _, index) => {
        if (index === 0) await seedMarketingConsent(customer.customerId);
        await renewMarketingConsent(
          customer.customerId,
          `2026-07-0${index + 2}T09:00:00Z`
        );
      },
      rows: (archive) => archive.replacedMarketingConsents,
    },
    {
      code: "legal-evidence",
      limit: "legalEvidenceEvents",
      add: (_, reservationFor, index) =>
        seedLegalEvidenceEvent(reservationFor(index)),
      rows: (archive) => archive.legalEvidenceEvents,
    },
    {
      code: "passkeys",
      limit: "passkeys",
      add: (customer, _, index) =>
        seedPasskey(customer, {
          name: `bound passkey ${index}`,
          aaguid: null,
          createdAt: `2026-04-0${index + 1}T08:00:00Z`,
        }),
      rows: (archive) => archive.passkeys,
    },
    {
      code: "connected-assistants",
      limit: "connectedAssistants",
      add: async (customer, _, index) => {
        const clientId = `bound-assistant-${crypto.randomUUID()}`;
        await seedAssistantClient({
          clientId,
          name: `Bound Agent ${index}`,
          uri: null,
        });
        await seedAssistantConsent(customer, {
          clientId,
          scopes: ["offerings:read"],
          connectedAt: `2026-05-0${index + 1}T08:00:00Z`,
          updatedAt: `2026-05-0${index + 1}T08:00:00Z`,
        });
      },
      rows: (archive) => archive.connectedAssistants,
    },
    {
      // Alternating, so every copied decision changes the account's choice.
      code: "analytics-consent",
      limit: "analyticsConsentDecisions",
      add: (customer, _, index) =>
        seedAnalyticsConsentDecision(customer, {
          decision: index % 2 === 0 ? "grant" : "withdraw",
          source: "backfill",
          decidedAt: `2026-06-0${index + 1}T10:00:00Z`,
        }),
      rows: (archive) => archive.analyticsConsentDecisions,
    },
    {
      // A reservation has one grant, so each grant brings its reservation.
      code: "access-grants",
      limit: "accessGrants",
      add: async (customer) =>
        seedAccessGrant((await seedReservation(customer)).id),
      rows: (archive) => archive.accessGrants,
    },
    {
      // Moves of one booking, all but the last PIN replaced.
      code: "access-grants",
      limit: "issuedPins",
      add: async (_, reservationFor, index) => {
        if (index === 0)
          movedGrantId = await seedAccessGrant(reservationFor(0));
        else await seedReplacedPin(movedGrantId);
      },
      rows: (archive) => archive.issuedPins,
    },
  ];

  const limit = 3;

  describe.each(boundedReads.map((read) => [read.limit, read] as const))(
    "the %s read",
    (name, read) => {
      test("returns exactly the limit, across reservations, and fails one row over it", async () => {
        const customer = await seedCustomer(`bound-${name}`);
        // Two reservations Dotypos doesn't list, so they count toward no
        // bounded read but the Workspace reservations, which seed their own.
        const reservations =
          read.limit === "reservations"
            ? []
            : [
                await seedReservation(customer, { inDotypos: false }),
                await seedReservation(customer, { inDotypos: false }),
              ];
        const reservationFor = (index: number) => {
          const reservation = reservations[index % reservations.length];
          if (!reservation) {
            throw new Error("Bounded read fixture has no seeded reservation");
          }
          return reservation.id;
        };
        const limits = { ...roomyLimits, [read.limit]: limit };
        for (let index = 0; index < limit; index += 1)
          await read.add(customer, reservationFor, index);

        const archive = await archiveFor(customer, limits);
        expect(read.rows(archive)).toHaveLength(limit);
        expect(read.pairedRows?.(archive) ?? []).toHaveLength(
          read.pairedRows ? limit : 0
        );

        await read.add(customer, reservationFor, limit);
        expect(await failureFor(customer, limits)).toMatchObject({
          _tag: "AccountDataExportLoadError",
          code: read.code,
          kind: "over-limit",
        });
      });
    }
  );
});
