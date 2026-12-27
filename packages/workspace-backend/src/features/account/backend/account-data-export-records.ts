import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { CustomerProfile } from "@deskohub/workspace-customer-api";
import {
  type AccountDataExportSectionPath,
  accountDataExportDocumentKinds,
} from "@deskohub/workspace-domain/features/account/account-data-export-sections";
import {
  CustomerAccountAccessError,
  type CustomerAccountId,
  isCustomerAccountAccessDenial,
} from "@deskohub/workspace-domain/features/account/customer-account";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { WithdrawalRecord } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-read-model";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import type { AccountDataExportSectionContents } from "@deskohub/workspace-rpc";
import { Context, Data, Effect, Layer, Schema } from "effect";
import { ReadLimitExceededError } from "../../../shared/backend/read-limit";
import type { CustomerInvoiceDelivery } from "../../accounting/customer-invoice-deliveries";
import type { InvoiceMetadata } from "../../accounting/invoice-record";
import type { CustomerDiscountApplicationRecord } from "../../checkout/backend/repositories/discount-application.repository";
import type { CustomerLatePaymentRecoveryRecord } from "../../checkout/backend/repositories/late-payment-recovery.repository";
import type { CustomerLegalEvidenceEventRecord } from "../../checkout/backend/repositories/legal-evidence-event.repository";
import type { CustomerPaymentAttemptRecord } from "../../checkout/backend/repositories/payment-attempt.repository";
import type { StoredAnalyticsConsentDecision } from "../../legal/backend/analytics-consent-ledger";
import type {
  CustomerMarketingConsent,
  ReplacedMarketingConsent,
} from "../../legal/backend/marketing-consent-ledger";
import type { CustomerBookedReservation } from "../../reservation/backend/customer-booked-reservations";
import type { CustomerReservationRecord } from "../../reservation/backend/workspace-reservation.repository";
import type {
  ReservationAccessGrantStatus,
  ReservationAccessIssuedPin,
} from "../../reservation-access/backend/reservation-access.repository";
import type { CustomerAccountSession } from "../auth/customer-account-session";
import type { LinkedCustomerAccount } from "../customer-account";
import type { AccountExportDocument } from "./account-export-invoice-documents";
import type {
  AccountExportConnectedAssistant,
  AccountExportPasskey,
} from "./auth/account-auth-export-records";
import { CurrentCustomerAccount } from "./current-customer-account";
import { requireAccountActivity } from "./customer-account-activity";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { requireLinkedCustomerAccount } from "./linked-customer-account";

/**
 * The session has no active account whose data it may export: signed out,
 * unverified, no linked Dotypos customer, a review account, or deletion
 * pending.
 */
export class AccountDataExportUnavailableError extends Data.TaggedError(
  "AccountDataExportUnavailableError"
) {}

/** Which step failed; with the failure kind, the only detail a load failure keeps or logs. */
export type AccountDataExportFailureCode =
  | "account.authority"
  | "dotypos.profile"
  | "reservations.workspace"
  | "reservations.dotypos"
  | "payments"
  | "late-payment-recoveries"
  | "discount-applications"
  | "invoices"
  | "invoice-deliveries"
  | "marketing-consent"
  | "legal-evidence"
  | "access-grants"
  | "withdrawals"
  | "passkeys"
  | "connected-assistants"
  | "analytics-consent"
  | "invoice-documents"
  | "archive";

/**
 * `unreadable`: the source failed or returned something it couldn't vouch
 * for. `over-limit`: the source holds more rows than the export policy
 * allows, so nothing of it was returned.
 */
export type AccountDataExportFailureKind = "unreadable" | "over-limit";

/**
 * The export couldn't be read. It keeps fixed values only, never the cause
 * or any part of the data read so far, and no partial export exists.
 */
export class AccountDataExportLoadError extends Data.TaggedError(
  "AccountDataExportLoadError"
)<{
  readonly code: AccountDataExportFailureCode;
  readonly kind: AccountDataExportFailureKind;
}> {}

/**
 * Logs the step's fixed values and what failed, and fails with the values
 * alone. The caller gets no cause, so this line is the only one that has it.
 */
export const failAccountDataExportLoad = (
  code: AccountDataExportFailureCode,
  kind: AccountDataExportFailureKind,
  cause?: unknown
) =>
  Effect.logError("Account data export could not be assembled", {
    failureCode: code,
    failureKind: kind,
    ...(cause !== undefined && { cause }),
  }).pipe(
    Effect.andThen(Effect.fail(new AccountDataExportLoadError({ code, kind })))
  );

/**
 * The export policy: the most rows each bounded section read may return.
 * Every limit bounds the whole section, never one reservation's share; a
 * customer over a limit gets no export.
 */
export type AccountDataExportLimits = {
  /** Workspace reservation records, and separately Dotypos reservations. */
  readonly reservations: number;
  readonly payments: number;
  readonly latePaymentRecoveries: number;
  readonly discountApplications: number;
  readonly invoices: number;
  readonly invoiceDeliveries: number;
  readonly replacedMarketingConsents: number;
  readonly legalEvidenceEvents: number;
  readonly accessGrants: number;
  readonly issuedPins: number;
  readonly withdrawals: number;
  readonly passkeys: number;
  readonly connectedAssistants: number;
  readonly analyticsConsentDecisions: number;
  /**
   * The most bytes the sections' JSON and the PDF documents may hold
   * together. It keeps an export inside one Workspace RPC frame (16 MiB) and
   * the Customer API's one forwarded response.
   */
  readonly archiveBytes: number;
};

/** The production export policy; tests provide smaller limits. */
export const AccountDataExportLimits =
  Context.Reference<AccountDataExportLimits>(
    "@deskohub-workspace/account/AccountDataExportLimits",
    {
      defaultValue: () => ({
        reservations: 500,
        payments: 2000,
        latePaymentRecoveries: 500,
        discountApplications: 2000,
        invoices: 500,
        invoiceDeliveries: 500,
        replacedMarketingConsents: 500,
        legalEvidenceEvents: 2000,
        accessGrants: 500,
        issuedPins: 2000,
        withdrawals: 500,
        passkeys: 500,
        connectedAssistants: 500,
        analyticsConsentDecisions: 2000,
        archiveBytes: 14 * 1024 * 1024,
      }),
    }
  );

/** What decides whether a session may export its account data. */
export type AccountDataExportAuthority =
  | CurrentCustomerAccount
  | CustomerAccountLinkRepository;

/**
 * The linked account whose data this session may export, and the session it
 * was resolved from. The identity section comes from this session, so it
 * must be the account the standing linked; the activity re-read stops a
 * pending deletion. Every refusal fails with
 * `AccountDataExportUnavailableError`, an unreadable authority with a load
 * failure. The export and the legal page's offer of it both authorize here,
 * so the page offers the download to exactly the sessions the export serves.
 */
export const authorizeAccountDataExport: Effect.Effect<
  {
    readonly account: LinkedCustomerAccount;
    readonly session: CustomerAccountSession;
  },
  AccountDataExportUnavailableError | AccountDataExportLoadError,
  AccountDataExportAuthority
> = Effect.gen(function* () {
  const account = yield* requireLinkedCustomerAccount;
  // Read again after resolution, as the identity section's source: a
  // session that ended or began awaiting deletion since is refused.
  const session = yield* Effect.flatMap(
    CurrentCustomerAccount,
    (current) => current.requireActive
  );
  if (session.accountId !== account.accountId) {
    return yield* new CustomerAccountAccessError({
      reason: "unauthenticated",
    });
  }
  yield* requireAccountActivity(
    yield* CustomerAccountLinkRepository,
    account.accountId
  );
  return { account, session };
}).pipe(
  Effect.catchTag(
    "CustomerAccountAccessError",
    (
      error
    ): Effect.Effect<
      never,
      AccountDataExportUnavailableError | AccountDataExportLoadError
    > =>
      isCustomerAccountAccessDenial(error)
        ? Effect.fail(new AccountDataExportUnavailableError())
        : failAccountDataExportLoad("account.authority", "unreadable", error)
  )
);

type ReservationScope = {
  readonly workspaceReservationIds: readonly WorkspaceReservationId[];
  readonly limit: number;
};

type CustomerScope = {
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly limit: number;
};

type AccountScope = {
  readonly accountId: CustomerAccountId;
  readonly limit: number;
};

/**
 * Where each section is read from, owned by the module behind it. A read
 * that holds more rows than `limit` fails with `ReadLimitExceededError`;
 * any other failure makes the section unreadable.
 */
export interface IAccountDataExportSources {
  readonly profile: (
    customerId: DotyposCustomerId
  ) => Effect.Effect<CustomerProfile | null, unknown>;
  readonly workspaceReservations: (
    input: CustomerScope
  ) => Effect.Effect<readonly CustomerReservationRecord[], unknown>;
  readonly bookedReservations: (
    input: CustomerScope
  ) => Effect.Effect<readonly CustomerBookedReservation[], unknown>;
  readonly payments: (
    input: ReservationScope
  ) => Effect.Effect<readonly CustomerPaymentAttemptRecord[], unknown>;
  readonly latePaymentRecoveries: (
    input: ReservationScope
  ) => Effect.Effect<readonly CustomerLatePaymentRecoveryRecord[], unknown>;
  readonly discountApplications: (
    input: ReservationScope
  ) => Effect.Effect<readonly CustomerDiscountApplicationRecord[], unknown>;
  readonly invoices: (
    input: CustomerScope
  ) => Effect.Effect<readonly InvoiceMetadata[], unknown>;
  readonly invoiceDeliveries: (
    input: CustomerScope
  ) => Effect.Effect<readonly CustomerInvoiceDelivery[], unknown>;
  /**
   * The PDF of every invoice in `invoices`, then of every credit note that
   * cancelled one; a document that can't be rendered fails the read.
   */
  readonly invoiceDocuments: (
    input: CustomerScope & { readonly maxBytes: number }
  ) => Effect.Effect<readonly AccountExportDocument[], unknown>;
  readonly marketingConsent: (
    customerId: DotyposCustomerId
  ) => Effect.Effect<CustomerMarketingConsent | null, unknown>;
  /** The earlier consents that later grants replaced. */
  readonly replacedMarketingConsents: (
    input: CustomerScope
  ) => Effect.Effect<readonly ReplacedMarketingConsent[], unknown>;
  readonly legalEvidenceEvents: (
    input: ReservationScope
  ) => Effect.Effect<readonly CustomerLegalEvidenceEventRecord[], unknown>;
  readonly accessGrants: (
    input: ReservationScope
  ) => Effect.Effect<readonly ReservationAccessGrantStatus[], unknown>;
  /** The hours of every PIN given, also those a later one replaced. */
  readonly issuedPins: (
    input: ReservationScope
  ) => Effect.Effect<readonly ReservationAccessIssuedPin[], unknown>;
  readonly withdrawals: (
    input: AccountScope
  ) => Effect.Effect<readonly WithdrawalRecord[], unknown>;
  readonly passkeys: (
    input: AccountScope
  ) => Effect.Effect<readonly AccountExportPasskey[], unknown>;
  readonly connectedAssistants: (
    input: AccountScope
  ) => Effect.Effect<readonly AccountExportConnectedAssistant[], unknown>;
  readonly analyticsConsentDecisions: (
    input: AccountScope
  ) => Effect.Effect<readonly StoredAnalyticsConsentDecision[], unknown>;
}

/** The modules each export section is read from. */
export class AccountDataExportSources extends Context.Service<
  AccountDataExportSources,
  IAccountDataExportSources
>()("@deskohub/workspace-backend/account/AccountDataExportSources") {}

/**
 * Each archive section's contents as the JSON its entry holds. Every
 * section is present: the wire contract leaves newer ones optional only so
 * an older backend's answer still decodes, and the website refuses it.
 */
export type AccountDataExportSectionJson = Required<
  typeof AccountDataExportSectionContents.Type
> &
  Record<AccountDataExportSectionPath, Schema.Json>;

/**
 * One PDF document entry of the archive: its archive path, under its kind's
 * directory, and its bytes.
 */
export type AccountDataExportDocument = {
  readonly path: string;
  readonly content: Uint8Array;
};

/** The authorized export of one account, read during one request. */
export type AccountDataExportSnapshot = {
  readonly generatedAt: Temporal.Instant;
  readonly sections: AccountDataExportSectionJson;
  /** The invoice PDFs, then the credit note PDFs. */
  readonly documents: readonly AccountDataExportDocument[];
};

interface IAccountDataExportRecords {
  /**
   * The signed-in customer's export. Any unreadable source or exceeded
   * limit fails the whole export.
   */
  readonly snapshot: Effect.Effect<
    AccountDataExportSnapshot,
    AccountDataExportUnavailableError | AccountDataExportLoadError
  >;
}

const decodeJson = Schema.decodeUnknownEffect(Schema.Json);

/**
 * A section's contents as the JSON its archive entry holds: instants become
 * ISO strings through their own serialization.
 */
const toSectionJson = (content: object | null) =>
  Effect.suspend(() => decodeJson(JSON.parse(JSON.stringify(content))));

/**
 * A signed-in customer's self-service data export. It re-authorizes from
 * the authoritative session, then reads every section through the module
 * that owns it, scoped to the linked Dotypos customer: reservation-keyed
 * sections take the ids of the Workspace reservations made for that
 * customer, so a reservation the account booked for someone else is never
 * read. Reads are plain and sequential, without a transaction (the export
 * spans Dotypos and Workspace, so a database snapshot wouldn't make it
 * atomic; the manifest says so). Nothing is stored, sent, or logged beyond a
 * fixed failure code.
 */
export class AccountDataExportRecords extends Context.Service<
  AccountDataExportRecords,
  IAccountDataExportRecords
>()("@deskohub/workspace-backend/account/AccountDataExportRecords") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const limits = yield* AccountDataExportLimits;
      const authority = Context.pick(
        CurrentCustomerAccount,
        CustomerAccountLinkRepository
      )(yield* Effect.context<AccountDataExportAuthority>());
      const sources = yield* AccountDataExportSources;

      const authorize = authorizeAccountDataExport.pipe(
        Effect.provideContext(authority)
      );

      const snapshot = Effect.gen(function* () {
        const { account, session } = yield* authorize;
        const dotyposCustomerId = account.dotyposCustomerId;

        const profile = yield* readSection(
          "dotypos.profile",
          sources.profile(dotyposCustomerId)
        );
        const reservations = yield* readSection(
          "reservations.workspace",
          sources.workspaceReservations({
            dotyposCustomerId,
            limit: limits.reservations,
          })
        );
        const booked = yield* readSection(
          "reservations.dotypos",
          sources.bookedReservations({
            dotyposCustomerId,
            limit: limits.reservations,
          })
        );
        const workspaceReservationIds = reservations.map(({ id }) => id);
        const paymentAttempts = yield* readSection(
          "payments",
          sources.payments({
            workspaceReservationIds,
            limit: limits.payments,
          })
        );
        const recoveries = yield* readSection(
          "late-payment-recoveries",
          sources.latePaymentRecoveries({
            workspaceReservationIds,
            limit: limits.latePaymentRecoveries,
          })
        );
        const discounts = yield* readSection(
          "discount-applications",
          sources.discountApplications({
            workspaceReservationIds,
            limit: limits.discountApplications,
          })
        );
        const issuedInvoices = yield* readSection(
          "invoices",
          sources.invoices({ dotyposCustomerId, limit: limits.invoices })
        );
        const deliveries = yield* readSection(
          "invoice-deliveries",
          sources.invoiceDeliveries({
            dotyposCustomerId,
            limit: limits.invoiceDeliveries,
          })
        );
        const marketingConsent = yield* readSection(
          "marketing-consent",
          sources.marketingConsent(dotyposCustomerId)
        );
        const replacedMarketingConsents = yield* readSection(
          "marketing-consent",
          sources.replacedMarketingConsents({
            dotyposCustomerId,
            limit: limits.replacedMarketingConsents,
          })
        );
        const legalEvidenceEvents = yield* readSection(
          "legal-evidence",
          sources.legalEvidenceEvents({
            workspaceReservationIds,
            limit: limits.legalEvidenceEvents,
          })
        );
        const grants = yield* readSection(
          "access-grants",
          sources.accessGrants({
            workspaceReservationIds,
            limit: limits.accessGrants,
          })
        );
        const issuedPins = yield* readSection(
          "access-grants",
          sources.issuedPins({
            workspaceReservationIds,
            limit: limits.issuedPins,
          })
        );
        const accountWithdrawals = yield* readSection(
          "withdrawals",
          sources.withdrawals({
            accountId: session.accountId,
            limit: limits.withdrawals,
          })
        );
        const passkeys = yield* readSection(
          "passkeys",
          sources.passkeys({
            accountId: session.accountId,
            limit: limits.passkeys,
          })
        );
        const connectedAssistants = yield* readSection(
          "connected-assistants",
          sources.connectedAssistants({
            accountId: session.accountId,
            limit: limits.connectedAssistants,
          })
        );
        const analyticsConsentDecisions = yield* readSection(
          "analytics-consent",
          sources.analyticsConsentDecisions({
            accountId: session.accountId,
            limit: limits.analyticsConsentDecisions,
          })
        );
        const invoiceDocuments = yield* readSection(
          "invoice-documents",
          sources.invoiceDocuments({
            dotyposCustomerId,
            limit: limits.invoices,
            maxBytes: limits.archiveBytes,
          })
        );

        const generatedAt = yield* currentInstant;
        const sections = yield* Effect.all({
          "identity.json": toSectionJson({
            accountId: session.accountId,
            email: session.email,
            emailVerified: true,
            displayName: session.displayName,
            localePreference: session.localePreference ?? null,
            accountCreatedAt: session.accountCreatedAt,
            accountUpdatedAt: session.accountUpdatedAt,
            deletionRequested: session.deletionRequested,
          }),
          "passkeys.json": toSectionJson(passkeys),
          "connected-assistants.json": toSectionJson(connectedAssistants),
          "dotypos-profile.json": toSectionJson(profile),
          "reservation-history.json": toSectionJson(
            withProducts(booked, reservations)
          ),
          "workspace-reservations.json": toSectionJson(reservations),
          "payments.json": toSectionJson({
            payments: paymentAttempts,
            latePaymentRecoveries: recoveries,
          }),
          "discount-applications.json": toSectionJson(discounts),
          "invoices.json": toSectionJson({
            invoices: issuedInvoices,
            customerEmailDeliveries: deliveries,
          }),
          "consents.json": toSectionJson({
            marketingConsent,
            replacedMarketingConsents,
            analyticsConsentDecisions,
            legalEvidenceEvents,
          }),
          "access-grants.json": toSectionJson({
            accessGrants: grants,
            issuedPins,
          }),
          "withdrawals.json": toSectionJson(accountWithdrawals),
        }).pipe(
          Effect.catch((cause) =>
            failAccountDataExportLoad("archive", "unreadable", cause)
          )
        );

        const documents = toArchiveDocuments(invoiceDocuments);
        if (archiveByteLength(sections, documents) > limits.archiveBytes) {
          return yield* failAccountDataExportLoad("archive", "over-limit");
        }

        return {
          generatedAt,
          sections,
          documents,
        } satisfies AccountDataExportSnapshot;
      }).pipe(Effect.withSpan("AccountDataExportRecords.snapshot"));

      return { snapshot } satisfies IAccountDataExportRecords;
    })
  );
}

/** The bytes the export's sections and documents hold together. */
const archiveByteLength = (
  sections: AccountDataExportSectionJson,
  documents: readonly AccountDataExportDocument[]
) =>
  documents.reduce(
    (total, { content }) => total + content.byteLength,
    Buffer.byteLength(JSON.stringify(sections), "utf8")
  );

/**
 * The PDF documents as archive entries, grouped by kind in the catalog's
 * order, each under its kind's directory and named after its number.
 */
const toArchiveDocuments = (
  documents: readonly AccountExportDocument[]
): readonly AccountDataExportDocument[] =>
  accountDataExportDocumentKinds.flatMap(({ kind, directory }) =>
    documents
      .filter((document) => document.kind === kind)
      .map(({ fileName, bytes }) => ({
        path: `${directory}${fileName}`,
        content: bytes,
      }))
  );

/**
 * Each Dotypos reservation with the product of the customer's Workspace
 * reservation record that names it. Dotypos holds no product, so a
 * reservation without a Workspace record, such as one booked at the desk,
 * has a null product.
 */
const withProducts = (
  booked: readonly CustomerBookedReservation[],
  reservations: readonly CustomerReservationRecord[]
) => {
  const products = new Map(
    reservations.flatMap(({ dotyposReservationId, product }) =>
      dotyposReservationId ? [[dotyposReservationId, product] as const] : []
    )
  );
  return booked.map((reservation) => ({
    ...reservation,
    product: products.get(reservation.dotyposReservationId) ?? null,
  }));
};

/**
 * Reads one section, mapping every failure to the section's fixed code. A
 * limit overflow is told apart so the logged code says which policy limit
 * a customer outgrew.
 */
const readSection = <A>(
  code: AccountDataExportFailureCode,
  read: Effect.Effect<A, unknown>
): Effect.Effect<A, AccountDataExportLoadError> =>
  read.pipe(
    Effect.catch((error) =>
      failAccountDataExportLoad(
        code,
        error instanceof ReadLimitExceededError ? "over-limit" : "unreadable",
        error
      )
    )
  );
