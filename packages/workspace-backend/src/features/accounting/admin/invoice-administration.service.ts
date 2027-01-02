import {
  type DotyposCustomer,
  type DotyposCustomerDetails,
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  DotyposService,
  getCustomerDisplayName,
} from "@deskohub/dotypos";
import {
  baseLocale,
  type SupportedLocale as Locale,
} from "@deskohub/i18n/locale-registry";
import { parsePhoneNumber } from "@deskohub/phone-number";
import type {
  AdministrationCorrectiveDocumentIdType,
  AdministrationDotyposCustomerIdType,
  AdministrationInvoiceCreateInputType,
  AdministrationInvoiceCustomerDetailsType,
  AdministrationInvoiceIdType,
  AdministrationInvoicePaymentStatusType,
  AdministrationWorkspaceReservationIdType,
} from "@deskohub/workspace-admin-api";
import {
  AdministrationCorrectiveDocumentId,
  AdministrationDotyposCustomerId,
  AdministrationInvoiceId,
  AdministrationWorkspaceReservationId,
} from "@deskohub/workspace-admin-api";
import {
  decodeInvoiceAdministrationId,
  InvoiceAdministrationNotFoundError,
} from "@deskohub/workspace-domain/features/accounting/admin/invoice-administration-identifier";
import { isUnreadableInvoiceListEntry as isUnreadableListEntry } from "@deskohub/workspace-domain/features/accounting/admin/invoice-list-entry";
import { invoiceBuyerSchema } from "@deskohub/workspace-domain/features/accounting/billing-identity";
import type { InvoiceBuyer } from "@deskohub/workspace-domain/features/accounting/billing-identity-schema";
import { correctiveDocumentIdSchema } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import { invoiceNumberSchema } from "@deskohub/workspace-domain/features/accounting/invoice";
import { InvoiceArchiveError } from "@deskohub/workspace-domain/features/accounting/invoice-archive";
import {
  InvoiceCancellationError,
  type InvoiceCancellationRecord,
  type InvoiceCorrectionSource,
  type InvoiceNoticeSummary,
  type InvoicePartialCreditCause,
  type InvoicePartialCreditRecord,
} from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import {
  getInvoiceDeliveryProgress,
  type InvoiceDeliveryProgress,
} from "@deskohub/workspace-domain/features/accounting/invoice-delivery-progress";
import type {
  InvoiceDeliveryStatus,
  InvoiceDeliverySummary,
} from "@deskohub/workspace-domain/features/accounting/invoice-email-delivery";
import { InvoicePaymentError } from "@deskohub/workspace-domain/features/accounting/invoice-payment";
import {
  type InvoiceId,
  invoiceIdSchema,
  invoiceVariableSymbolSchema,
  type ManualInvoiceIssuer,
  type ManualInvoiceProvenance,
  toManualInvoiceProvenance,
} from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import {
  remainingInvoiceAmount,
  sumDecimalAmounts,
  validateStaffCorrectiveEventDate,
} from "@deskohub/workspace-domain/features/accounting/partial-refund-credit-note-policy";
import {
  reportChanged,
  reportVerdict,
} from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import type { AdministrationHref } from "@deskohub/workspace-domain/features/administration/administration-href";
import type { AdministrationCustomerName } from "@deskohub/workspace-domain/features/administration/customer-name";
import { getAdministrationPagination } from "@deskohub/workspace-domain/features/administration/listing";
import type {
  AdministrationActor,
  AdministrationSource,
} from "@deskohub/workspace-domain/features/administrators/administration-source";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { defaultPhoneRegion } from "@deskohub/workspace-domain/features/i18n/phone-region";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  defaultWorkspaceCurrencyCode,
  findWorkspaceCurrencyDefinition,
} from "@deskohub/workspace-domain/shared/money/currencies";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  currentPlainDate,
  type PlainDate,
  plainDateStringSchema,
  temporalInstantToPlainDate,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  BigDecimal,
  Context,
  Data,
  DateTime,
  Effect,
  Layer,
  Match,
  Option,
  Result,
  Schema,
} from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import { WorkspaceLocks } from "../../../db/workspace-locks";
import { WorkspaceDotyposLayer } from "../../../shared/backend/config/dotypos.config";
import { AdministrationCustomerDirectory } from "../../administration/customer-directory.service";
import {
  describeAdministrationCustomer,
  isFindableAdministrationCustomer,
} from "../../administration/customer-identity";
import { ReservationAdministrationService } from "../../administration/reservation-administration.service";
import { isPassInvoiceStillSent } from "../../passes/backend/unfinished-pass-purchase";
import { AccountingStorage } from "../accounting-storage";
import { renderCorrectiveDocumentPdfFile } from "../backend/corrective-document-pdf";
import {
  type InvoiceEmailDeliveryResult,
  InvoiceEmailDeliveryService,
} from "../backend/invoice-email-delivery.service";
import { renderInvoicePdf, renderInvoicePdfFile } from "../backend/invoice-pdf";
import { toDotyposCustomerBillingDetails } from "../billing-identity";
import {
  type Invoice,
  type InvoicedPass,
  InvoiceRepository,
  type InvoiceSelection,
  type UnreadableInvoice,
} from "../invoice.repository";
import { InvoiceArchiveRepository } from "../invoice-archive.repository";
import { InvoiceCancellationRepository } from "../invoice-cancellation.repository";
import {
  type InvoiceCancellationOutcome,
  type InvoiceCancellationPlan,
  InvoiceCancellationService,
} from "../invoice-cancellation.service";
import { makeManualInvoiceDocument } from "../invoice-document";
import {
  isEntryPackInvoiceDocument,
  isLineItemInvoiceDocument,
  isManualInvoiceDocument,
} from "../invoice-document-schema";
import {
  InvoiceEmailDeliveryRepository,
  noInvoiceDeliveries,
} from "../invoice-email-delivery.repository";
import { getInvoicePresentation } from "../invoice-presentation";
import {
  getInvoicePaymentStatus,
  getInvoiceSettlement,
  getInvoiceTotal,
  type InvoiceSettlement,
} from "../invoice-settlement";
import {
  invoiceEnabledCurrencyDefinitions,
  isInvoiceCurrencyPayable,
  normalizeManualInvoiceInput,
  normalizeManualInvoiceLines,
} from "../manual-invoice";
import {
  mergeOwedInvoiceEmails,
  type OwedInvoiceEmails,
  owedEmailsAfterDelivery,
  owedEmailsAfterFailure,
  reportOwedEmails,
  reportOwedEmailsFailure,
} from "../owed-invoice-emails";
import {
  ManualInvoiceCreationRequestError,
  ManualInvoiceCreationRequests,
} from "./manual-invoice-creation-requests.service";

export type InvoiceAdministrationListQuery = Pick<
  InvoiceSelection,
  "number" | "customerId" | "reservationId" | "passId"
> & {
  readonly sort?:
    | "invoiceNumber"
    | "issuedAt"
    | "customer"
    | "total"
    | "paymentStatus"
    | "source"
    | "delivery";
  readonly direction?: "asc" | "desc";
  readonly page?: number;
  readonly payment?: AdministrationInvoicePaymentStatusType;
  readonly delivery?: InvoiceDeliveryProgress;
  /**
   * Shows only this many of the newest matches, for a record's own page,
   * and opens no other document.
   */
  readonly newest?: number;
  /** Also list archived invoices; the Admin UI never does. */
  readonly includeArchived?: boolean;
};

/**
 * Whether a single-invoice read serves an archived invoice. The Admin UI
 * reads with `false`, so an archived invoice is the admin 404 there; the
 * administration API, `dhw` and agent tools read with `true`.
 */
type InvoiceAdministrationReadScope = {
  readonly includeArchived: boolean;
};

type InvoiceAdministrationPage<
  Item extends InvoiceAdministrationListEntry = InvoiceAdministrationListItem,
> = {
  readonly items: readonly Item[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly pageCount: number;
  /** Tells a caller the list was narrowed, which older backends don't. */
  readonly filtersApplied: true;
};

type InvoiceAdministrationDelivery = Readonly<
  Record<"customer" | "internal", InvoiceDeliveryStatus>
>;

type InvoiceAdministrationSource =
  | "pass-purchase"
  | "reservation-request"
  | "post-order-link"
  | AdministrationSource
  | "legacy";

export type InvoiceAdministrationListItem = {
  readonly id: AdministrationInvoiceIdType;
  readonly invoiceNumber: string;
  readonly issuedAt: string;
  readonly customerId: AdministrationDotyposCustomerIdType;
  readonly customerName: string;
  readonly reservationId: AdministrationWorkspaceReservationIdType | null;
  readonly total: string;
  readonly currency: string;
  readonly paymentStatus: AdministrationInvoicePaymentStatusType;
  readonly source: InvoiceAdministrationSource;
  /** The product a pass purchase's invoice bills; `null` for any other. */
  readonly passProduct: InvoicedPass["product"] | null;
  readonly actor: string | null;
  readonly delivery: InvoiceAdministrationDelivery;
  readonly needsAttention: boolean;
  /** `null` while the invoice is live. */
  readonly cancellation: InvoiceAdministrationCancellation | null;
  readonly partialCredits?: readonly InvoiceAdministrationPartialCredit[];
  readonly creditedAmount?: string;
  readonly remainingAmount?: string;
  /** When the cancelled invoice was hidden from the Admin UI. */
  readonly archivedAt: string | null;
  readonly replacesInvoiceId: AdministrationInvoiceIdType | null;
  readonly replacedByInvoiceId: AdministrationInvoiceIdType | null;
};

export type InvoiceAdministrationTableItem = InvoiceAdministrationListItem & {
  readonly actorName: string | null;
};

/**
 * An invoice whose document could not be read, listed only from its
 * unencrypted columns: it has no customer, total, payment status, source or
 * delivery, and offers no action that needs the document.
 */
export type InvoiceAdministrationUnreadableListItem = {
  readonly documentUnavailable: true;
  readonly id: AdministrationInvoiceIdType;
  readonly invoiceNumber: string;
  readonly issuedAt: string;
  /** When the invoice was cancelled; `null` while it is live. */
  readonly cancelledAt: string | null;
  readonly archivedAt: string | null;
  readonly replacesInvoiceId: AdministrationInvoiceIdType | null;
  readonly replacedByInvoiceId: AdministrationInvoiceIdType | null;
};

/** A row of the Admin UI's invoice list. */
export type InvoiceAdministrationListEntry =
  | InvoiceAdministrationListItem
  | InvoiceAdministrationUnreadableListItem;

/** Who cancelled the invoice, when, how and why, and its corrective document. */
export type InvoiceAdministrationCancellation = {
  readonly cancelledAt: string;
  readonly cause: "invoice_cancellation" | "reservation_cancellation";
  readonly source: AdministrationSource;
  /** The administrator's login email when they cancelled, or empty when initiated by customer withdrawal. */
  readonly actor: string;
  readonly initiatedBy?: "customer_withdrawal";
  readonly correctiveDocumentNumber: string;
  readonly correctiveDocumentIssuedAt: string;
  readonly correctiveDocumentPdfUrl: AdministrationHref;
  readonly notices: InvoiceNoticeSummary;
};

/** One partial credit note issued against an invoice. */
export type InvoiceAdministrationPartialCredit = {
  readonly id: AdministrationCorrectiveDocumentIdType;
  readonly documentNumber: string;
  readonly issuedAt: string;
  readonly creditedAmount: string;
  readonly currency: string;
  readonly cause: InvoicePartialCreditCause;
  readonly source: InvoiceCorrectionSource;
  readonly actor: string | null;
  readonly pdfUrl: AdministrationHref;
  readonly notices: InvoiceNoticeSummary;
};

export type InvoiceAdministrationPartialCreditResult = {
  readonly invoiceId: AdministrationInvoiceIdType;
  readonly outcome: "credited" | "already_credited";
  readonly partialCredit: InvoiceAdministrationPartialCredit;
};

/** What cancelling or partially crediting the live invoice would do. */
export type InvoiceAdministrationCancellationPlan = Pick<
  InvoiceCancellationPlan,
  | "customerNotice"
  | "passStaysActive"
  | "reservation"
  | "partialCreditAllowed"
  | "suggestedCreditAmount"
> & {
  readonly creditedAmount?: string;
  readonly remainingAmount?: string;
};

export type InvoiceAdministrationDetail = InvoiceAdministrationListItem & {
  /** `null` once the invoice is cancelled. */
  readonly cancellationPlan: InvoiceAdministrationCancellationPlan | null;
  readonly locale: Locale;
  readonly serviceDate: string | null;
  readonly dueDate: string | null;
  readonly paidOn: string | null;
  readonly variableSymbol: string | null;
  readonly lines: readonly {
    readonly description: string;
    readonly price: string;
  }[];
  readonly buyer: InvoiceBuyer;
  readonly pdfUrl: AdministrationHref;
  /** For the Admin UI; the administration API contract does not carry it. */
  readonly settlement: InvoiceSettlement;
};

export type InvoiceAdministrationCustomer = AdministrationCustomerName & {
  readonly id: string;
  readonly email: string | null;
  readonly details: AdministrationInvoiceCustomerDetailsType;
};

type InvoiceAdministrationCreateResult = {
  readonly invoiceId: AdministrationInvoiceIdType;
  readonly invoiceNumber: string;
  readonly changed: boolean;
  readonly needsAttention: boolean;
};

type InvoiceAdministrationRetryResult = {
  readonly invoiceId: AdministrationInvoiceIdType;
  readonly changed: boolean;
  readonly needsAttention: boolean;
  /** A cancelled invoice's notices, which were retried instead of its email. */
  readonly notices: InvoiceNoticeSummary | null;
  /**
   * The reservation the invoice bills, whose cancellation shows the notice a
   * delivered invoice email owes. For the Admin UI; the administration API
   * contract does not carry it.
   */
  readonly reservationId: AdministrationWorkspaceReservationIdType | null;
};

type InvoiceAdministrationCancelInput = {
  readonly invoiceId: string;
  readonly actor: AdministrationActor;
  /** The operator saw that the customer will be emailed a cancellation notice. */
  readonly confirmedCustomerNotice: boolean;
  /**
   * Optional Prague calendar date (YYYY-MM-DD) when the cancellation event
   * happened. Defaults to today; must not be in the future or before the
   * corrected invoice's issue date.
   */
  readonly eventDate?: string;
  /**
   * The reservation cancellation the operator confirmed, required when the
   * invoice bills a live reservation: both are cancelled together.
   */
  readonly reservation?: {
    readonly sendCancellationEmail: boolean;
  };
};

export type InvoiceAdministrationCancelResult = {
  readonly invoiceId: AdministrationInvoiceIdType;
  readonly outcome: "cancelled" | "already_cancelled";
  readonly cancellation: InvoiceAdministrationCancellation;
  /** Set when the invoice's reservation was cancelled with it. */
  readonly reservation: {
    readonly reservationId: AdministrationWorkspaceReservationIdType;
    readonly outcome: "cancelled" | "already_cancelled";
    readonly email: "not_requested" | "sent" | "failed";
  } | null;
};

type InvoiceAdministrationArchiveResult = {
  readonly invoiceId: AdministrationInvoiceIdType;
  readonly archivedAt: string;
  /** False when the invoice was already archived. */
  readonly changed: boolean;
};

type InvoiceAdministrationPaymentResult = {
  readonly invoiceId: AdministrationInvoiceIdType;
  readonly paidOn: PlainDate;
  /** False when the same payment was already recorded. */
  readonly changed: boolean;
};

export type InvoiceAdministrationCustomerErrorReason =
  | "billing-details-invalid"
  | "currency-not-payable"
  | "customer-deleted"
  | "customer-email-ambiguous"
  | "customer-id-invalid"
  | "customer-id-missing"
  | "invoice-id-reused";

export class InvoiceAdministrationCustomerError extends Data.TaggedError(
  "InvoiceAdministrationCustomerError"
)<{
  readonly reason: InvoiceAdministrationCustomerErrorReason;
  readonly message: string;
}> {}

export class InvoiceAdministrationInProgressError extends Data.TaggedError(
  "InvoiceAdministrationInProgressError"
)<{
  readonly invoiceId: AdministrationInvoiceIdType;
  readonly message: string;
}> {}

/**
 * The provider accepted the invoice's email before, with other content, so it
 * refused to send the retry. It may accept one again after a day.
 */
export class InvoiceEmailAlreadyAcceptedError extends Data.TaggedError(
  "InvoiceEmailAlreadyAcceptedError"
)<{
  readonly invoiceId: string;
  readonly message: string;
}> {}

type ManualInvoiceCreationClaim = Effect.Success<
  ReturnType<ManualInvoiceCreationRequests["Service"]["claim"]>
>;

const makeInvoiceAdministrationService = Effect.gen(function* () {
  const database = yield* WorkspaceDatabase;
  const { transaction } = yield* WorkspaceDatabase;
  const invoices = yield* InvoiceRepository;
  const deliveries = yield* InvoiceEmailDeliveryService;
  const deliveryLedger = yield* InvoiceEmailDeliveryRepository;
  const dotypos = yield* DotyposService;
  const customerDirectory = yield* AdministrationCustomerDirectory;
  const creationRequests = yield* ManualInvoiceCreationRequests;
  const cancellation = yield* InvoiceCancellationService;
  const cancellationRecords = yield* InvoiceCancellationRepository;
  const archives = yield* InvoiceArchiveRepository;
  const reservationAdministration = yield* ReservationAdministrationService;

  const prepare = Effect.fn("InvoiceAdministrationService.prepare")(function* (
    input: AdministrationInvoiceCreateInputType,
    issuer: ManualInvoiceIssuer
  ) {
    const provenance = toManualInvoiceProvenance(issuer);
    const currency = findWorkspaceCurrencyDefinition(input.currency);
    if (!currency || !isInvoiceCurrencyPayable(currency.code)) {
      return yield* new InvoiceAdministrationCustomerError({
        reason: "currency-not-payable",
        message: "No receiving account is configured for the invoice currency.",
      });
    }
    const buyer = yield* toBuyer(input.customer.details);
    yield* normalizeManualInvoiceLines({
      currency: currency.code,
      lines: input.lines,
    });
    const invoiceId = invoiceIdSchema.make(input.invoiceId);
    return {
      invoiceId,
      provenance,
      buyer,
      forCustomer: (dotyposCustomerId: DotyposCustomerId) => ({
        invoiceId,
        dotyposCustomerId,
        buyer,
        deliveryEmail: input.customer.details.email,
        locale: input.locale,
        serviceDate: plainDateStringSchema.make(input.serviceDate),
        payment: {
          ...input.payment,
          date: plainDateStringSchema.make(input.payment.date),
        },
        currency: currency.code,
        ...(input.variableSymbol && {
          variableSymbol: invoiceVariableSymbolSchema.make(
            input.variableSymbol
          ),
        }),
        lines: input.lines,
        provenance,
      }),
    };
  });

  /** The invoices with their delivery and cancellation standing, as the list shows them. */
  const toListItems = (stored: readonly Invoice[]) => {
    const ids = stored.map(({ id }) => id);
    const partialCreditInvoiceIds = stored.flatMap(({ partialCredits, id }) =>
      (partialCredits?.length ?? 0) > 0 ? [id] : []
    );
    return Effect.all([
      deliveryLedger.status(ids),
      cancellationRecords.findMany(
        stored.flatMap(({ cancellation, id }) => (cancellation ? [id] : []))
      ),
      partialCreditInvoiceIds.length > 0
        ? cancellationRecords.findPartialCreditsForInvoices(
            partialCreditInvoiceIds
          )
        : Effect.succeed(
            new Map<InvoiceId, readonly InvoicePartialCreditRecord[]>()
          ),
      invoices.findInvoicedPasses(stored),
      currentPragueDate,
    ]).pipe(
      Effect.map(
        ([statuses, cancellations, partialCreditsByInvoice, passes, today]) =>
          stored.map((invoice) =>
            toListItem(
              invoice,
              statuses.get(invoice.id) ?? noInvoiceDeliveries,
              cancellations.get(invoice.id) ?? null,
              partialCreditsByInvoice.get(invoice.id) ?? [],
              passes,
              today
            )
          )
      )
    );
  };

  /** The invoices whose emails got as far as `progress`, from the email ledger. */
  const withDeliveryProgress = Effect.fn(
    "InvoiceAdministrationService.withDeliveryProgress"
  )(function* (ids: readonly InvoiceId[], progress: InvoiceDeliveryProgress) {
    const [deliveries, cancellations, partialCredits] = yield* Effect.all([
      deliveryLedger.status(ids),
      cancellationRecords.findMany(ids),
      cancellationRecords.findPartialCreditsForInvoices(ids),
    ]);
    return ids.filter((id) => {
      const delivery = deliveries.get(id) ?? noInvoiceDeliveries;
      const cancellation = cancellations.get(id) ?? null;
      return (
        getInvoiceDeliveryProgress({
          cancellation,
          delivery,
          needsAttention: needsDeliveryAttention(
            delivery,
            cancellation,
            partialCredits.get(id) ?? []
          ),
        }) === progress
      );
    });
  });

  /**
   * What the list opens: everything the database can tell about the query
   * narrows it before any document is decrypted. `total` is given when only
   * the newest matches are opened.
   */
  const narrow = Effect.fn("InvoiceAdministrationService.narrow")(function* ({
    customerId,
    delivery,
    includeArchived,
    newest,
    number,
    passId,
    payment,
    reservationId,
  }: InvoiceAdministrationListQuery) {
    const selection: InvoiceSelection = {
      ...(customerId !== undefined && { customerId }),
      ...(number !== undefined && { number }),
      ...(passId !== undefined && { passId }),
      ...(reservationId !== undefined && { reservationId }),
      ...(!includeArchived && { excludeArchived: true }),
      ...(payment !== undefined && payment !== "paid" && { maybeUnpaid: true }),
    };
    if (delivery === undefined && newest === undefined) return { selection };
    const found = yield* invoices.findIds(selection);
    const ids =
      delivery === undefined
        ? found
        : yield* withDeliveryProgress(found, delivery);
    // A payment or delivery filter also drops what the documents rule out, so
    // it opens every match first.
    return newest === undefined ||
      payment !== undefined ||
      delivery !== undefined
      ? { selection: { ids } }
      : { selection: { ids: ids.slice(0, newest) }, total: ids.length };
  });

  /** Strict: an invoice whose document cannot be read fails the listing. */
  const list = Effect.fn("InvoiceAdministrationService.list")(
    (query: InvoiceAdministrationListQuery = {}) =>
      Effect.flatMap(narrow(query), ({ selection, total }) =>
        invoices.list(selection).pipe(
          Effect.flatMap((stored) =>
            toListItems(stored.filter(isListed(query)))
          ),
          Effect.map((items) =>
            toPage(items.filter(matchesStanding(query)), query, total)
          )
        )
      )
  );

  const findIssuingAdministratorNames = Effect.fn(
    "InvoiceAdministrationService.findIssuingAdministratorNames"
  )(function* (invoiceIds: InvoiceId[]) {
    const names = new Map<AdministrationInvoiceIdType, string>();
    if (invoiceIds.length === 0) return names;

    const links = yield* invoices
      .findManualIssuerProfileLinks(invoiceIds)
      .pipe(
        Effect.catch(() =>
          Effect.logWarning("Invoice issuer profiles unavailable").pipe(
            Effect.as([])
          )
        )
      );
    if (links.length === 0) return names;

    const customers = yield* customerDirectory.findMany(
      links.map(({ customerId }) => customerId)
    );
    const now = yield* DateTime.nowAsDate;
    for (const { invoiceId, customerId } of links) {
      const customer = customers.get(customerId);
      if (!customer || !isFindableAdministrationCustomer(customer, now))
        continue;
      const name = getCustomerDisplayName({
        firstName: customer.firstName,
        lastName: customer.lastName,
      });
      if (name) names.set(AdministrationInvoiceId.make(invoiceId), name);
    }
    return names;
  });

  /**
   * The Admin UI's list: `list`, except that an invoice whose document
   * cannot be read is listed from its unencrypted columns, and the read logs
   * them once. The administration API keeps the strict `list`.
   */
  const listWithUnreadable = Effect.fn(
    "InvoiceAdministrationService.listWithUnreadable"
  )((query: InvoiceAdministrationListQuery = {}) =>
    narrow(query).pipe(
      Effect.flatMap(({ selection, total }) =>
        invoices.listWithUnreadable(selection).pipe(
          Effect.tap(({ unreadable }) =>
            unreadable.length === 0
              ? Effect.void
              : Effect.logWarning("Invoice documents unavailable", {
                  count: unreadable.length,
                  invoiceIds: unreadable.map(({ id }) => id),
                })
          ),
          Effect.flatMap(({ readable, unreadable }) =>
            toListItems(readable.filter(isListed(query))).pipe(
              Effect.map((items): readonly InvoiceAdministrationListEntry[] => [
                ...items,
                ...unreadable.filter(isListed(query)).map(toUnreadableListItem),
              ])
            )
          ),
          Effect.map((entries) =>
            toPage(entries.filter(matchesStanding(query)), query, total)
          )
        )
      ),
      Effect.flatMap((page) =>
        findIssuingAdministratorNames(
          page.items.flatMap((item) =>
            "documentUnavailable" in item || !item.actor
              ? []
              : [invoiceIdSchema.make(item.id)]
          )
        ).pipe(
          Effect.map((names) => ({
            ...page,
            items: page.items.map((item) =>
              "documentUnavailable" in item
                ? item
                : { ...item, actorName: names.get(item.id) ?? null }
            ),
          }))
        )
      )
    )
  );

  /** The invoice the scope may read; an archived one is not found for the Admin UI. */
  const findReadable = Effect.fn("InvoiceAdministrationService.findReadable")(
    function* (invoiceId: string, scope: InvoiceAdministrationReadScope) {
      const id = yield* decodeInvoiceAdministrationId(invoiceId);
      const stored = yield* invoices.findById(id);
      if (!stored || (stored.archivedAt !== null && !scope.includeArchived))
        return yield* new InvoiceAdministrationNotFoundError({ invoiceId });
      return stored;
    }
  );

  const get = Effect.fn("InvoiceAdministrationService.get")(function* (
    invoiceId: string,
    scope: InvoiceAdministrationReadScope
  ) {
    const stored = yield* findReadable(invoiceId, scope);
    const statuses = yield* deliveryLedger.status([stored.id]);
    const record = stored.cancellation
      ? yield* cancellationRecords.find(stored.id)
      : null;
    const partialCreditRecords =
      (stored.partialCredits?.length ?? 0) > 0
        ? ((yield* cancellationRecords.findPartialCreditsForInvoices([
            stored.id,
          ])).get(stored.id) ?? [])
        : [];
    const plan = stored.cancellation
      ? null
      : yield* cancellation.plan(stored.id);
    return toDetail(
      stored,
      statuses.get(stored.id) ?? noInvoiceDeliveries,
      record,
      partialCreditRecords,
      plan && {
        customerNotice: plan.customerNotice,
        reservation: plan.reservation,
        passStaysActive: plan.passStaysActive,
        creditedAmount: plan.invoice.creditedAmount,
        remainingAmount: plan.invoice.remainingAmount,
        partialCreditAllowed: plan.partialCreditAllowed,
        suggestedCreditAmount: plan.suggestedCreditAmount,
      },
      yield* invoices.findInvoicedPasses([stored]),
      yield* currentPragueDate
    );
  });

  const needsAttention = Effect.fn(
    "InvoiceAdministrationService.needsAttention"
  )(function* (invoiceId: InvoiceId) {
    const statuses = yield* deliveryLedger.status([invoiceId]);
    return (statuses.get(invoiceId) ?? noInvoiceDeliveries).needsAttention;
  });

  const getPdf = Effect.fn("InvoiceAdministrationService.getPdf")(function* (
    invoiceId: string,
    scope: InvoiceAdministrationReadScope
  ) {
    const stored = yield* findReadable(invoiceId, scope);
    return yield* renderInvoicePdfFile(
      stored.document,
      stored.recordedPayment,
      stored.partialCredits
    );
  });

  /**
   * The corrective document of a cancelled invoice, rendered from its stored
   * snapshot. An invoice that isn't cancelled has none and is not found, like
   * an archived one outside the scope.
   */
  const getCorrectiveDocumentPdf = Effect.fn(
    "InvoiceAdministrationService.getCorrectiveDocumentPdf"
  )(function* (invoiceId: string, scope: InvoiceAdministrationReadScope) {
    const stored = yield* findReadable(invoiceId, scope);
    if (!stored.cancellation)
      return yield* new InvoiceAdministrationNotFoundError({ invoiceId });
    const document = yield* cancellationRecords.loadCorrectiveDocument(
      stored.id
    );
    // A cancellation always records its corrective document.
    if (!document) {
      return yield* new InvoiceCancellationError({
        code: "document_unavailable",
        invoiceId: stored.id,
        message: "The invoice's corrective document could not be loaded.",
      });
    }
    return yield* renderCorrectiveDocumentPdfFile(document);
  });

  /** One partial credit note PDF for the invoice, rendered from its stored document. */
  const getPartialCreditPdf = Effect.fn(
    "InvoiceAdministrationService.getPartialCreditPdf"
  )(function* (
    invoiceId: string,
    creditNoteId: string,
    scope: InvoiceAdministrationReadScope
  ) {
    const stored = yield* findReadable(invoiceId, scope);
    const decodedCreditId = Schema.decodeUnknownOption(
      correctiveDocumentIdSchema
    )(creditNoteId);
    if (
      Option.isNone(decodedCreditId) ||
      !(stored.partialCredits ?? []).some(
        ({ id }) => id === decodedCreditId.value
      )
    ) {
      return yield* new InvoiceAdministrationNotFoundError({ invoiceId });
    }
    const document = yield* cancellationRecords.loadPartialCreditDocument(
      decodedCreditId.value
    );
    if (!document) {
      return yield* new InvoiceCancellationError({
        code: "document_unavailable",
        invoiceId: stored.id,
        message: "The partial credit note document could not be loaded.",
      });
    }
    return yield* renderCorrectiveDocumentPdfFile(document);
  });

  const searchCustomers = Effect.fn(
    "InvoiceAdministrationService.searchCustomers"
  )(function* (query: string) {
    const { customers } = yield* customerDirectory.search(query);
    const now = yield* DateTime.nowAsDate;
    return customers.map((customer) => toCustomer(customer, now));
  });

  const preview = Effect.fn("InvoiceAdministrationService.preview")(function* (
    input: AdministrationInvoiceCreateInputType,
    issuer: ManualInvoiceIssuer
  ) {
    const prepared = yield* prepare(input, issuer);
    const normalized = yield* normalizeManualInvoiceInput(
      prepared.forCustomer(DotyposCustomerIdSchema.make("preview"))
    );
    return yield* renderInvoicePdf(
      makeManualInvoiceDocument({
        normalized,
        invoiceNumber: invoiceNumberSchema.make("PREVIEW-0000000000"),
        issuedAt: Temporal.Now.instant(),
      }),
      null
    );
  });

  const create = Effect.fn("InvoiceAdministrationService.create")(function* (
    input: AdministrationInvoiceCreateInputType,
    issuer: ManualInvoiceIssuer
  ) {
    const prepared = yield* prepare(input, issuer);
    const { invoiceId, provenance } = prepared;
    const issueForCustomer = (dotyposCustomerId: DotyposCustomerId) =>
      invoices.issueManual({
        ...prepared.forCustomer(dotyposCustomerId),
        issuedBy: issuer.administrator,
      });
    // The claim decides whether this request may issue: different input or
    // an unfinished concurrent creation refuses it, and a completed one must
    // still have its invoice.
    const findClaimedInvoice = Effect.fnUntraced(function* (
      claim: ManualInvoiceCreationClaim
    ) {
      if (claim.kind === "mismatch") {
        return yield* new InvoiceAdministrationCustomerError({
          reason: "invoice-id-reused",
          message: "Invoice id was already used with different input.",
        });
      }
      if (claim.kind === "in-progress") {
        return yield* new InvoiceAdministrationInProgressError({
          invoiceId: input.invoiceId,
          message:
            "This invoice is already being created. Try the same request again shortly.",
        });
      }
      const existing = yield* invoices.findById(input.invoiceId);
      if (claim.kind === "completed" && !existing) {
        return yield* new ManualInvoiceCreationRequestError({
          message: "The completed invoice creation request has no invoice.",
        });
      }
      return existing;
    });
    // An invoice issued before keeps its customer unless the request names
    // one; otherwise the request's customer is resolved first.
    const issueLocked = Effect.fnUntraced(function* (existing: Invoice | null) {
      if (existing) {
        return yield* issueForCustomer(
          input.customer.kind === "existing"
            ? yield* decodeDotyposCustomerId(input.customer.customerId)
            : DotyposCustomerIdSchema.make(existing.dotyposCustomerId)
        );
      }
      const customerResolution = resolveCustomer(
        dotypos,
        input.customer,
        prepared.buyer
      );
      return yield* (
        input.customer.kind === "new"
          ? transaction(
              WorkspaceLocks.customerEmail(input.customer.details.email).pipe(
                Effect.andThen(customerResolution)
              )
            )
          : customerResolution
      ).pipe(
        Effect.flatMap((customer) => decodeDotyposCustomerId(customer.id)),
        Effect.flatMap(issueForCustomer)
      );
    });
    const issuance = yield* transaction(
      WorkspaceLocks.manualInvoiceCreation(invoiceId).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const claim = yield* creationRequests.claim({
              invoiceId,
              normalizedRequestJson: getManualInvoiceCreationRequestJson(
                input,
                provenance
              ),
            });
            const lockedIssuance = yield* issueLocked(
              yield* findClaimedInvoice(claim)
            );
            if (claim.kind === "claimed") {
              yield* creationRequests.complete(invoiceId);
            }
            return lockedIssuance;
          })
        )
      )
    );
    const delivery = yield* deliveries
      .deliverByInvoiceId({ invoiceId: issuance.invoice.id })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Invoice email delivery needs attention", {
            cause,
            invoiceId: issuance.invoice.id,
          })
        ),
        Effect.result
      );
    const attention = yield* needsAttention(issuance.invoice.id);
    // An invoice issued before may still owe its email, which this request
    // then sends.
    yield* issuance.changed
      ? reportVerdict("changed")
      : reportOwedEmails(
          Result.match(delivery, {
            onFailure: owedEmailsAfterFailure,
            onSuccess: (result) => owedEmailsOf(result, attention),
          })
        );
    return {
      invoiceId: AdministrationInvoiceId.make(issuance.invoice.id),
      invoiceNumber: issuance.invoice.invoiceNumber,
      changed: issuance.changed,
      needsAttention: attention,
    } satisfies InvoiceAdministrationCreateResult;
  });

  /**
   * Retries what the invoice still owes: the original invoice email of a
   * live invoice, or the cancellation notices of a cancelled one. A
   * cancelled invoice's original email is never sent again.
   */
  const retry = Effect.fn("InvoiceAdministrationService.retry")(function* (
    invoiceId: string
  ) {
    const id = yield* decodeInvoiceAdministrationId(invoiceId);
    const stored = yield* invoices.findById(id);
    if (!stored)
      return yield* new InvoiceAdministrationNotFoundError({ invoiceId });
    const reservationId = stored.workspaceReservationId
      ? AdministrationWorkspaceReservationId.make(stored.workspaceReservationId)
      : null;
    if (stored.cancellation) {
      const delivery = yield* cancellation.retryNotices(stored.id);
      yield* reportOwedEmails(delivery.owed);
      return {
        invoiceId: AdministrationInvoiceId.make(id),
        changed: delivery.changed,
        needsAttention: delivery.notices.needsAttention,
        notices: delivery.notices,
        reservationId,
      } satisfies InvoiceAdministrationRetryResult;
    }
    const { paymentAttemptId } = stored;
    const orStillSending = (owed: OwedInvoiceEmails) =>
      owed === "not_delivered" && paymentAttemptId !== null
        ? isPassInvoiceStillSent(
            paymentAttemptIdSchema.make(paymentAttemptId)
          ).pipe(
            Effect.provideService(WorkspaceDatabase, database),
            Effect.map((sent) => (sent ? "still_sending" : owed)),
            Effect.orElseSucceed(() => owed)
          )
        : Effect.succeed(owed);
    const result = yield* deliveries.deliverByInvoiceId({ invoiceId: id }).pipe(
      Effect.tapError((error) =>
        orStillSending(owedEmailsAfterFailure(error)).pipe(
          Effect.flatMap(reportOwedEmailsFailure)
        )
      ),
      Effect.catchIf(
        ({ code }) => code === "email_already_accepted",
        () =>
          new InvoiceEmailAlreadyAcceptedError({
            invoiceId: id,
            message:
              "The email provider already accepted this invoice email with earlier content, so it refused the changed repeat. The recipient most likely has it: check with them first. For 24 hours after the first attempt a retry is refused; later, it sends another copy.",
          })
      )
    );
    const originalNeedsAttention = yield* needsAttention(stored.id);
    const retried = {
      changed: result.status === "delivered" && result.changed,
      needsAttention: originalNeedsAttention,
    };
    const owedOutcomes: OwedInvoiceEmails[] = [
      owedEmailsOf(result, originalNeedsAttention),
    ];
    let partialNotices: InvoiceNoticeSummary | null = null;
    if ((stored.partialCredits?.length ?? 0) > 0) {
      const partialRetry = yield* cancellation.retryNotices(stored.id).pipe(
        Effect.catchIf(
          (cause) => cause.code === "not_found",
          () => Effect.succeed(null)
        )
      );
      if (partialRetry) {
        partialNotices = partialRetry.notices;
        if (partialRetry.changed) retried.changed = true;
        if (partialRetry.notices.needsAttention) retried.needsAttention = true;
        owedOutcomes.push(partialRetry.owed);
      }
    }
    yield* reportOwedEmails(
      yield* orStillSending(mergeOwedInvoiceEmails(owedOutcomes))
    );
    return {
      invoiceId: AdministrationInvoiceId.make(id),
      ...retried,
      notices: partialNotices,
      reservationId,
    } satisfies InvoiceAdministrationRetryResult;
  });

  const toCancelResult = (
    outcome: InvoiceCancellationOutcome,
    reservation: InvoiceAdministrationCancelResult["reservation"]
  ): InvoiceAdministrationCancelResult => ({
    invoiceId: AdministrationInvoiceId.make(outcome.cancellation.invoiceId),
    outcome: outcome.outcome,
    cancellation: toCancellation(outcome.cancellation),
    reservation,
  });

  /**
   * Cancels the invoice with a corrective document. An invoice that bills a
   * live reservation is cancelled only with it, through the reservation's
   * cancellation, so the reservation's confirmation is required; every other
   * invoice is cancelled alone. A replay answers `already_cancelled`.
   */
  const cancelPlanned = Effect.fn("InvoiceAdministrationService.cancelPlanned")(
    function* (input: InvoiceAdministrationCancelInput) {
      const id = invoiceIdSchema.make(
        yield* decodeInvoiceAdministrationId(input.invoiceId)
      );
      const plan = yield* cancellation.plan(id).pipe(
        Effect.catchIf(
          (cause) => cause.code === "not_found",
          () =>
            Effect.fail(
              new InvoiceAdministrationNotFoundError({
                invoiceId: input.invoiceId,
              })
            )
        )
      );
      const eventDate =
        input.eventDate !== undefined
          ? plainDateStringSchema.make(input.eventDate)
          : undefined;
      const cancelAlone = () =>
        cancellation
          .cancelStandalone({
            invoiceId: id,
            actor: input.actor,
            confirmedCustomerNotice: input.confirmedCustomerNotice,
            ...(eventDate !== undefined && { eventDate }),
          })
          .pipe(Effect.map((outcome) => toCancelResult(outcome, null)));
      if (plan.invoice.cancelled) return yield* cancelAlone();
      if (eventDate !== undefined) {
        const timeZone = workspaceSiteConstants.location.timeZone;
        const today = yield* currentPlainDate(timeZone);
        const validated = validateStaffCorrectiveEventDate({
          eventDate,
          invoiceIssuedOn: plan.invoice.issuedOn,
          today,
          timeZone,
        });
        if (!validated.ok) {
          return yield* new InvoiceCancellationError({
            code: validated.reason,
            invoiceId: id,
            message:
              validated.reason === "event_date_in_future"
                ? "The accounting event date cannot be in the future."
                : "The accounting event date cannot be before the corrected invoice's issue date.",
          });
        }
      }
      if (plan.reservation === "cancellation_in_progress") {
        return yield* new InvoiceCancellationError({
          code: "reservation_cancellation_in_progress",
          invoiceId: id,
          message:
            "The invoice's reservation is being cancelled. Try again once that finishes.",
        });
      }
      if (
        plan.reservation !== "cancels_reservation" ||
        !plan.invoice.reservationId
      )
        return yield* cancelAlone();
      if (!input.reservation) {
        return yield* new InvoiceCancellationError({
          code: "reservation_confirmation_required",
          invoiceId: id,
          message:
            "Cancelling this invoice also cancels its reservation. Confirm the reservation cancellation too.",
        });
      }
      const reservationId: WorkspaceReservationId = plan.invoice.reservationId;
      const cancelled = yield* reservationAdministration.cancel({
        ...input.reservation,
        reservationId,
        actor: input.actor,
        confirmedConsequences: {
          invoice: true,
          customerNotice: input.confirmedCustomerNotice,
        },
        ...(eventDate !== undefined && { invoiceEventDate: eventDate }),
      });
      const reservation = {
        reservationId: AdministrationWorkspaceReservationId.make(reservationId),
        outcome: cancelled.outcome,
        email: cancelled.email,
      };
      const record = yield* cancellationRecords.find(id);
      // The reservation was cancelled meanwhile without this invoice, as a
      // legacy cancellation left it: it is cancelled alone now.
      if (!record) {
        return yield* cancelAlone().pipe(
          Effect.map((result) => ({ ...result, reservation }))
        );
      }
      return toCancelResult(
        {
          outcome:
            cancelled.invoice?.invoiceId === id
              ? cancelled.invoice.outcome
              : "already_cancelled",
          cancellation: record,
        },
        reservation
      );
    }
  );

  const credit = Effect.fn("InvoiceAdministrationService.credit")(
    function* (input: {
      readonly invoiceId: string;
      readonly amount: string;
      readonly actor: AdministrationActor;
      readonly confirmedCustomerNotice: boolean;
      readonly eventDate?: string;
      readonly requestId?: string;
    }) {
      const id = invoiceIdSchema.make(
        yield* decodeInvoiceAdministrationId(input.invoiceId)
      );
      const eventDate =
        input.eventDate !== undefined
          ? plainDateStringSchema.make(input.eventDate)
          : undefined;
      const outcome = yield* cancellation
        .creditStandalone({
          invoiceId: id,
          amount: input.amount,
          actor: input.actor,
          confirmedCustomerNotice: input.confirmedCustomerNotice,
          ...(eventDate !== undefined && { eventDate }),
          requestId: input.requestId,
        })
        .pipe(
          Effect.catchIf(
            (cause) => cause.code === "not_found",
            () =>
              Effect.fail(
                new InvoiceAdministrationNotFoundError({
                  invoiceId: input.invoiceId,
                })
              )
          )
        );
      yield* reportChanged(outcome.outcome === "credited");
      return {
        invoiceId: AdministrationInvoiceId.make(id),
        outcome: outcome.outcome,
        partialCredit: toPartialCredit(outcome.partialCredit),
      } satisfies InvoiceAdministrationPartialCreditResult;
    }
  );

  const cancel = Effect.fn("InvoiceAdministrationService.cancel")(
    (input: InvoiceAdministrationCancelInput) =>
      cancelPlanned(input).pipe(
        // The invoice's verdict, over the one its reservation reported.
        Effect.tap(({ outcome, reservation }) =>
          reportChanged(
            outcome === "cancelled" || reservation?.outcome === "cancelled"
          )
        )
      )
  );

  /**
   * Hides a cancelled invoice from the Admin UI. It stays retained and
   * readable through the administration API. A live invoice is refused;
   * archiving again changes nothing and keeps the first actor.
   */
  const archive = Effect.fn("InvoiceAdministrationService.archive")(
    function* (input: {
      readonly invoiceId: string;
      readonly actor: AdministrationActor;
    }) {
      const id = invoiceIdSchema.make(
        yield* decodeInvoiceAdministrationId(input.invoiceId)
      );
      const archived = yield* archives
        .archive({ invoiceId: id, actor: input.actor })
        .pipe(
          Effect.catchIf(
            (cause) =>
              cause instanceof InvoiceArchiveError &&
              cause.code === "not_found",
            () =>
              Effect.fail(
                new InvoiceAdministrationNotFoundError({
                  invoiceId: input.invoiceId,
                })
              )
          )
        );
      yield* reportChanged(archived.changed);
      return {
        invoiceId: AdministrationInvoiceId.make(id),
        archivedAt: archived.archive.archivedAt.toString(),
        changed: archived.changed,
      } satisfies InvoiceAdministrationArchiveResult;
    }
  );

  /**
   * Records the date a manual invoice issued as unpaid was paid. The issued
   * document stays as it is; every reader of its payment status reads the
   * record. Nothing is sent to the customer.
   */
  const markPaid = Effect.fn("InvoiceAdministrationService.markPaid")(
    function* (input: {
      readonly invoiceId: string;
      readonly paidOn: string;
      readonly actor: AdministrationActor;
    }) {
      const id = invoiceIdSchema.make(
        yield* decodeInvoiceAdministrationId(input.invoiceId)
      );
      const recorded = yield* invoices
        .recordPayment({
          invoiceId: id,
          paidOn: plainDateStringSchema.make(input.paidOn),
          actor: input.actor,
        })
        .pipe(
          Effect.catchIf(
            (cause) =>
              cause instanceof InvoicePaymentError &&
              cause.code === "not_found",
            () =>
              Effect.fail(
                new InvoiceAdministrationNotFoundError({
                  invoiceId: input.invoiceId,
                })
              )
          )
        );
      yield* reportChanged(recorded.changed);
      return {
        invoiceId: AdministrationInvoiceId.make(id),
        paidOn: recorded.payment.paidOn,
        changed: recorded.changed,
      } satisfies InvoiceAdministrationPaymentResult;
    }
  );

  const getCreationDefaults = Effect.fn(
    "InvoiceAdministrationService.getCreationDefaults"
  )(function* () {
    const today = Temporal.Now.zonedDateTimeISO(
      workspaceSiteConstants.location.timeZone
    ).toPlainDate();
    return {
      currencies: invoiceEnabledCurrencyDefinitions,
      defaultCurrency: defaultWorkspaceCurrencyCode,
      defaultServiceDate: today.toString(),
      defaultDueDate: today.add({ days: 14 }).toString(),
      suggestedVariableSymbol: yield* invoices.getSuggestedVariableSymbol(),
    };
  });

  return {
    archive,
    cancel,
    create,
    credit,
    get,
    getCorrectiveDocumentPdf,
    getCreationDefaults,
    getPartialCreditPdf,
    getPdf,
    list,
    listWithUnreadable,
    markPaid,
    preview,
    retry,
    searchCustomers,
  };
});

/** A cancelled invoice's original email is never sent, so it owes none. */
const owedEmailsOf = (
  result: InvoiceEmailDeliveryResult,
  needsAttention: boolean
) =>
  result.status === "delivered"
    ? owedEmailsAfterDelivery({ changed: result.changed, needsAttention })
    : "none_owed";

export class InvoiceAdministrationService extends Context.Service<
  InvoiceAdministrationService,
  Effect.Success<typeof makeInvoiceAdministrationService>
>()("@deskohub-workspace/accounting/InvoiceAdministrationService") {
  static Default = Layer.effect(this, makeInvoiceAdministrationService).pipe(
    // The directory has one implementation: tests substitute `DotyposService` beneath it.
    Layer.provide(AdministrationCustomerDirectory.Default)
  );

  /**
   * Invoice administration over the deployment's integrations, leaving the
   * database, its advisory lock and the queue publisher to the caller.
   */
  static overHost = <E, R>(
    reservations: Layer.Layer<ReservationAdministrationService, E, R>
  ) =>
    this.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          AccountingStorage.LiveOverDatabase,
          InvoiceEmailDeliveryRepository.Default,
          InvoiceArchiveRepository.Default,
          InvoiceCancellationService.LiveOverDatabase,
          reservations,
          ManualInvoiceCreationRequests.LiveOverDatabase,
          InvoiceEmailDeliveryService.LiveOverDatabase,
          WorkspaceDotyposLayer
        )
      )
    );

  static LiveOverHost = this.overHost(
    ReservationAdministrationService.LiveOverHost
  );

  /**
   * Invoice administration over the deployment's live integrations, leaving
   * the queue publisher to the caller: each deployment publishes its own way.
   */
  static Live = this.LiveOverHost.pipe(
    Layer.provide(WorkspaceDatabaseAdvisoryLock.Default),
    Layer.provide(WorkspaceDatabase.Default)
  );
}

const decodeDotyposCustomerId = (customerId: string | undefined) =>
  Schema.decodeUnknownEffect(DotyposCustomerIdSchema)(customerId).pipe(
    Effect.mapError(
      () =>
        new InvoiceAdministrationCustomerError({
          reason: "customer-id-missing",
          message: "Dotypos returned a customer without an id.",
        })
    )
  );

const resolveCustomer = Effect.fn(
  "InvoiceAdministrationService.resolveCustomer"
)(function* (
  dotypos: Context.Service.Shape<typeof DotyposService>,
  input: AdministrationInvoiceCreateInputType["customer"],
  buyer: InvoiceBuyer
) {
  const details = toDotyposDetails(input.details, buyer);
  if (input.kind === "existing") {
    const customerId = yield* Schema.decodeUnknownEffect(
      DotyposCustomerIdSchema
    )(input.customerId).pipe(
      Effect.mapError(
        () =>
          new InvoiceAdministrationCustomerError({
            reason: "customer-id-invalid",
            message: "The selected customer id is invalid.",
          })
      )
    );
    const customer = yield* dotypos.getCustomer(customerId);
    const now = yield* DateTime.nowAsDate;
    // A customer Dotypos no longer has gets the same answer as a deleted or
    // expired one; neither has its details updated.
    if (
      Option.isNone(customer) ||
      !isFindableAdministrationCustomer(customer.value, now)
    )
      return yield* new InvoiceAdministrationCustomerError({
        reason: "customer-deleted",
        message: "The selected customer is deleted or expired.",
      });
    return yield* dotypos.updateCustomerDetails(customerId, details);
  }

  // The lookup compares whole addresses case-insensitively and leaves out
  // deleted customers only when an active one matches, so lifecycle is
  // decided here, as administration's customer search decides it.
  const found = yield* dotypos.findCustomer(
    { firstName: details.firstName, email: details.email },
    { lookupFields: ["email"] }
  );
  if (found._tag === "NotFound") return yield* dotypos.createCustomer(details);
  const now = yield* DateTime.nowAsDate;
  const [customer, ...others] = found.matches.filter((match) =>
    isFindableAdministrationCustomer(match, now)
  );
  // An email held only by deleted or expired customers creates no duplicate:
  // an expired customer may still reactivate its account by that email.
  if (!customer)
    return yield* new InvoiceAdministrationCustomerError({
      reason: "customer-deleted",
      message: "Every customer with this email is deleted or expired.",
    });
  if (others.length > 0)
    return yield* new InvoiceAdministrationCustomerError({
      reason: "customer-email-ambiguous",
      message:
        "Multiple Dotypos customers use this email. Select the correct existing customer.",
    });
  return yield* dotypos.updateCustomerDetails(customer.id, details);
});

const toDotyposDetails = (
  details: AdministrationInvoiceCustomerDetailsType,
  buyer: InvoiceBuyer
): DotyposCustomerDetails => ({
  firstName: details.firstName ?? "",
  lastName: details.lastName ?? "",
  email: details.email,
  // Not a visitor's input: the phone is the Dotypos customer's stored one or
  // what an administrator enters for the business's own customer, so a number
  // without a country calling code is a national one of the business's
  // market, the base locale's region, whatever the Admin's language.
  phone: Option.getOrUndefined(
    parsePhoneNumber(details.phone ?? "", defaultPhoneRegion(baseLocale))
  ),
  ...toDotyposCustomerBillingDetails(buyer),
});

const toBuyer = Effect.fn("InvoiceAdministrationService.toBuyer")(
  (details: AdministrationInvoiceCustomerDetailsType) =>
    Schema.decodeUnknownEffect(invoiceBuyerSchema, {
      onExcessProperty: "error",
    })({
      kind: details.kind,
      legalName:
        details.kind === "business"
          ? details.companyName
          : `${details.firstName} ${details.lastName}`.trim(),
      ...(details.kind === "business" && {
        companyId: details.companyId,
        ...(details.vatId && { vatId: details.vatId }),
      }),
      address: details.address,
    }).pipe(
      Effect.mapError(
        () =>
          new InvoiceAdministrationCustomerError({
            reason: "billing-details-invalid",
            message: "Complete valid billing details are required.",
          })
      )
    )
);

/** A Dotypos text field without surrounding whitespace; absent reads as "". */
const customerText = (value: string | null | undefined) => value?.trim() ?? "";

const toCustomerAddress = (customer: DotyposCustomer) => {
  const line2 = customerText(customer.addressLine2);
  return {
    line1: customerText(customer.addressLine1),
    ...(line2 && { line2 }),
    city: customerText(customer.city),
    postalCode: customerText(customer.zip),
    country: customerText(customer.country).toUpperCase() || "CZ",
  };
};

/**
 * The billing details a Dotypos customer prefills: a business when it has a
 * company name, otherwise a person.
 */
const toCustomerDetails = (
  customer: DotyposCustomer
): AdministrationInvoiceCustomerDetailsType => {
  const phone = customerText(customer.phone);
  const common = {
    email: customerText(customer.email),
    ...(phone && { phone }),
    firstName: customerText(customer.firstName) || undefined,
    lastName: customerText(customer.lastName) || undefined,
    address: toCustomerAddress(customer),
  };
  const companyName = customerText(customer.companyName);
  if (!companyName) {
    return {
      ...common,
      kind: "person",
      firstName: customerText(customer.firstName),
      lastName: customerText(customer.lastName),
    };
  }
  const vatId = customerText(customer.vatId);
  return {
    ...common,
    kind: "business",
    companyName,
    companyId: customerText(customer.companyId),
    ...(vatId && { vatId }),
  };
};

/** A searched customer, named at `now`, the time it was read. */
const toCustomer = (
  customer: DotyposCustomer,
  now: Date
): InvoiceAdministrationCustomer => {
  const { phone: _phone, ...described } = describeAdministrationCustomer(
    customer,
    now
  );
  return { ...described, details: toCustomerDetails(customer) };
};

const resolveAdminCancellationCause = (
  cause: InvoiceCancellationRecord["cause"],
  isReservationInvoice: boolean
): "reservation_cancellation" | "invoice_cancellation" => {
  if (cause === "customer_withdrawal") {
    return isReservationInvoice
      ? "reservation_cancellation"
      : "invoice_cancellation";
  }
  return cause;
};

const toCancellation = (
  record: InvoiceCancellationRecord,
  isReservationInvoice = false
): InvoiceAdministrationCancellation =>
  record.source === "customer-withdrawal"
    ? {
        cancelledAt: record.cancelledAt.toString(),
        cause: isReservationInvoice
          ? "reservation_cancellation"
          : "invoice_cancellation",
        source: "admin-ui",
        actor: "",
        initiatedBy: "customer_withdrawal",
        correctiveDocumentNumber: record.correctiveDocumentNumber,
        correctiveDocumentIssuedAt:
          record.correctiveDocumentIssuedAt.toString(),
        correctiveDocumentPdfUrl: invoiceAdministrationPath(
          record.invoiceId,
          "corrective-document"
        ),
        notices: record.notices,
      }
    : {
        cancelledAt: record.cancelledAt.toString(),
        cause: resolveAdminCancellationCause(
          record.cause,
          isReservationInvoice
        ),
        source: record.source,
        actor: record.actor.email ?? "",
        correctiveDocumentNumber: record.correctiveDocumentNumber,
        correctiveDocumentIssuedAt:
          record.correctiveDocumentIssuedAt.toString(),
        correctiveDocumentPdfUrl: invoiceAdministrationPath(
          record.invoiceId,
          "corrective-document"
        ),
        notices: record.notices,
      };

const toPartialCredit = (
  record: InvoicePartialCreditRecord
): InvoiceAdministrationPartialCredit => ({
  id: AdministrationCorrectiveDocumentId.make(record.id),
  documentNumber: record.documentNumber,
  issuedAt: record.issuedAt.toString(),
  creditedAmount: record.creditedAmount,
  currency: record.currency,
  cause: record.cause,
  source: record.source,
  actor: record.actor.email,
  pdfUrl: `/admin/invoices/${encodeURIComponent(record.invoiceId)}/credit-notes/${encodeURIComponent(record.id)}/pdf`,
  notices: record.notices,
});

/** Whether the list query shows the invoice: the Admin UI never lists a hidden one. */
const isListed =
  (query: InvoiceAdministrationListQuery) =>
  (invoice: { readonly archivedAt: Temporal.Instant | null }) =>
    query.includeArchived || invoice.archivedAt === null;

/**
 * Whether the invoice's payment and delivery match the query. Both come from
 * the decrypted document and the email ledger, so an unreadable invoice
 * matches neither filter.
 */
const matchesStanding =
  ({ delivery, payment }: InvoiceAdministrationListQuery) =>
  (entry: InvoiceAdministrationListEntry) =>
    (payment === undefined && delivery === undefined) ||
    (!isUnreadableInvoiceListEntry(entry) &&
      (payment === undefined || entry.paymentStatus === payment) &&
      (delivery === undefined ||
        getInvoiceDeliveryProgress(entry) === delivery));

const toPage = <Item extends InvoiceAdministrationListEntry>(
  items: readonly Item[],
  query: InvoiceAdministrationListQuery,
  /** Every match, when `items` are only the newest of them. */
  total = items.length
): InvoiceAdministrationPage<Item> => {
  const sorted = sortInvoiceAdministrationItems(items, query);
  const pageSize = query.newest ?? 24;
  const pagination = getAdministrationPagination({
    pageSize,
    requestedPage: query.page,
    total,
  });
  return {
    items: sorted.slice(pagination.offset, pagination.offset + pageSize),
    total,
    page: pagination.page,
    pageSize,
    pageCount: pagination.pageCount,
    filtersApplied: true,
  };
};

/**
 * A cancelled invoice's own email no longer needs attention; its cancellation
 * and partial-credit notices may.
 */
const needsDeliveryAttention = (
  delivery: Pick<InvoiceDeliverySummary, "needsAttention">,
  cancellation: InvoiceCancellationRecord | null,
  partialCredits: readonly InvoicePartialCreditRecord[]
) =>
  (cancellation?.notices ?? delivery).needsAttention ||
  partialCredits.some(({ notices }) => notices.needsAttention);

const toUnreadableListItem = (
  invoice: UnreadableInvoice
): InvoiceAdministrationUnreadableListItem => ({
  documentUnavailable: true,
  id: AdministrationInvoiceId.make(invoice.id),
  invoiceNumber: invoice.invoiceNumber,
  issuedAt: invoice.issuedAt.toString(),
  cancelledAt: invoice.cancellation?.cancelledAt.toString() ?? null,
  archivedAt: invoice.archivedAt?.toString() ?? null,
  replacesInvoiceId: invoice.replacesInvoiceId
    ? AdministrationInvoiceId.make(invoice.replacesInvoiceId)
    : null,
  replacedByInvoiceId: invoice.replacedByInvoiceId
    ? AdministrationInvoiceId.make(invoice.replacedByInvoiceId)
    : null,
});

const toListItem = (
  invoice: Invoice,
  deliverySummary: InvoiceDeliverySummary,
  cancellationRecord: InvoiceCancellationRecord | null,
  partialCreditRecords: readonly InvoicePartialCreditRecord[],
  passes: ReadonlyMap<OrderId, InvoicedPass>,
  today: PlainDate
): InvoiceAdministrationListItem => {
  const document = invoice.document;
  const manual = isManualInvoiceDocument(document);
  const total = getInvoiceTotal(document);
  const partialCredits = partialCreditRecords.map(toPartialCredit);
  const creditedAmount = sumDecimalAmounts(
    partialCreditRecords.map((credit) => credit.creditedAmount)
  );
  const remainingAmount = cancellationRecord
    ? "0.00"
    : remainingInvoiceAmount({
        invoiceTotal: total.amount,
        alreadyCredited: creditedAmount,
      });
  return {
    id: AdministrationInvoiceId.make(invoice.id),
    invoiceNumber: invoice.invoiceNumber,
    issuedAt: invoice.issuedAt.toString(),
    customerId: AdministrationDotyposCustomerId.make(invoice.dotyposCustomerId),
    customerName: document.buyer.legalName,
    reservationId: invoice.workspaceReservationId
      ? AdministrationWorkspaceReservationId.make(
          invoice.workspaceReservationId
        )
      : null,
    total: total.amount,
    currency: total.currency,
    paymentStatus: getInvoicePaymentStatus(
      document,
      invoice.recordedPayment,
      today,
      invoice.partialCredits
    ),
    source: isEntryPackInvoiceDocument(document)
      ? "pass-purchase"
      : (document.provenance?.source ?? "legacy"),
    passProduct: isEntryPackInvoiceDocument(document)
      ? (passes.get(document.orderId)?.product ?? null)
      : null,
    actor: manual ? document.provenance.actor : null,
    delivery: {
      customer: deliverySummary.customer,
      internal: deliverySummary.internal,
    },
    needsAttention: needsDeliveryAttention(
      deliverySummary,
      cancellationRecord,
      partialCreditRecords
    ),
    cancellation:
      cancellationRecord &&
      toCancellation(
        cancellationRecord,
        invoice.workspaceReservationId !== null
      ),
    ...(partialCredits.length > 0 && {
      partialCredits,
      creditedAmount,
      remainingAmount,
    }),
    archivedAt: invoice.archivedAt?.toString() ?? null,
    replacesInvoiceId: invoice.replacesInvoiceId
      ? AdministrationInvoiceId.make(invoice.replacesInvoiceId)
      : null,
    replacedByInvoiceId: invoice.replacedByInvoiceId
      ? AdministrationInvoiceId.make(invoice.replacedByInvoiceId)
      : null,
  };
};

const toDetail = (
  invoice: Invoice,
  delivery: InvoiceDeliverySummary,
  cancellationRecord: InvoiceCancellationRecord | null,
  partialCreditRecords: readonly InvoicePartialCreditRecord[],
  cancellationPlan: InvoiceAdministrationCancellationPlan | null,
  passes: ReadonlyMap<OrderId, InvoicedPass>,
  today: PlainDate
): InvoiceAdministrationDetail => {
  const summary = {
    ...toListItem(
      invoice,
      delivery,
      cancellationRecord,
      partialCreditRecords,
      passes,
      today
    ),
    cancellationPlan,
  };
  const document = invoice.document;
  const settlement = getInvoiceSettlement(
    document,
    invoice.recordedPayment,
    invoice.partialCredits
  );
  // The contract reports the due date a manual invoice states even when
  // nothing is due; the Admin UI shows it only when payment is requested.
  const terms = Match.value(settlement).pipe(
    Match.tagsExhaustive({
      Paid: ({ paidOn }) => ({ dueDate: null, paidOn }),
      PaymentRequested: ({ dueDate }) => ({ dueDate, paidOn: null }),
      NothingDue: ({ statedDueDate }) => ({
        dueDate: statedDueDate,
        paidOn: null,
      }),
    })
  );
  if (isLineItemInvoiceDocument(document)) {
    return {
      ...summary,
      locale: document.locale,
      serviceDate: document.serviceDate,
      ...terms,
      variableSymbol: document.variableSymbol,
      lines: document.lines,
      buyer: document.buyer,
      // The API keeps this unprefixed; the proxy opens it in the operator's language.
      pdfUrl: invoiceAdministrationPath(invoice.id, "pdf"),
      settlement,
    };
  }
  const presentation = getInvoicePresentation(
    document,
    invoice.recordedPayment,
    invoice.partialCredits
  );
  return {
    ...summary,
    locale: document.locale,
    // The administration contract carries a calendar date; the service date
    // of a reservation invoice is the Prague date of its fulfillment instant.
    serviceDate: document.fulfilledAt
      ? temporalInstantToPlainDate({
          instant: Temporal.Instant.from(document.fulfilledAt),
          timeZone: workspaceSiteConstants.location.timeZone,
        }).toString()
      : null,
    ...terms,
    variableSymbol: null,
    lines: presentation.lines.map(({ description, amount }) => ({
      description,
      price: amount,
    })),
    buyer: document.buyer,
    // The API keeps this unprefixed; the proxy opens it in the operator's language.
    pdfUrl: invoiceAdministrationPath(invoice.id, "pdf"),
    settlement,
  };
};

const currentPragueDate = currentPlainDate(
  workspaceSiteConstants.location.timeZone
);

/** Whether the list row is an invoice whose document could not be read. */
const isUnreadableInvoiceListEntry: (
  entry: InvoiceAdministrationListEntry
) => entry is InvoiceAdministrationUnreadableListItem = isUnreadableListEntry;

/**
 * Oldest first. The ISO strings don't compare as text: their fraction drops
 * trailing zeros, so ".12Z" would sort after ".123Z".
 */
const compareIssueTime = (
  left: InvoiceAdministrationListEntry,
  right: InvoiceAdministrationListEntry
) =>
  Temporal.Instant.compare(
    Temporal.Instant.from(left.issuedAt),
    Temporal.Instant.from(right.issuedAt)
  );

/**
 * Orders the list. An unreadable invoice sorts by its issue time and number
 * like any other; it has no customer, total, payment status, source or
 * delivery, so by those it follows every readable invoice, newest first.
 */
export const sortInvoiceAdministrationItems = <
  Item extends InvoiceAdministrationListEntry,
>(
  items: readonly Item[],
  query: InvoiceAdministrationListQuery
) => {
  const direction = query.direction === "asc" ? 1 : -1;
  const needsAttention = (item: InvoiceAdministrationListEntry) =>
    !isUnreadableInvoiceListEntry(item) && item.needsAttention;
  return items.toSorted((left, right) => {
    if (!query.sort) {
      return (
        Number(needsAttention(right)) - Number(needsAttention(left)) ||
        compareIssueTime(right, left)
      );
    }
    if (query.sort === "invoiceNumber" || query.sort === "issuedAt") {
      const compared =
        query.sort === "issuedAt"
          ? compareIssueTime(left, right)
          : left.invoiceNumber.localeCompare(right.invoiceNumber);
      return compared * direction || left.id.localeCompare(right.id);
    }
    if (
      isUnreadableInvoiceListEntry(left) ||
      isUnreadableInvoiceListEntry(right)
    ) {
      return (
        Number(isUnreadableInvoiceListEntry(left)) -
          Number(isUnreadableInvoiceListEntry(right)) ||
        compareIssueTime(right, left) ||
        left.id.localeCompare(right.id)
      );
    }
    const compared = {
      customer: left.customerName.localeCompare(right.customerName),
      total: BigDecimal.Order(
        BigDecimal.fromStringUnsafe(left.total),
        BigDecimal.fromStringUnsafe(right.total)
      ),
      paymentStatus: left.paymentStatus.localeCompare(right.paymentStatus),
      source:
        left.source.localeCompare(right.source) ||
        (left.passProduct ?? "").localeCompare(right.passProduct ?? ""),
      delivery: Number(left.needsAttention) - Number(right.needsAttention),
    }[query.sort];
    return compared * direction || left.id.localeCompare(right.id);
  });
};

export const getManualInvoiceCreationRequestJson = (
  input: AdministrationInvoiceCreateInputType,
  provenance: ManualInvoiceProvenance
) =>
  JSON.stringify({
    invoiceId: input.invoiceId,
    customer:
      input.customer.kind === "existing"
        ? {
            kind: input.customer.kind,
            customerId: input.customer.customerId.trim(),
            details: getNormalizedCustomerDetails(input.customer.details),
          }
        : {
            kind: input.customer.kind,
            details: getNormalizedCustomerDetails(input.customer.details),
          },
    locale: input.locale,
    serviceDate: input.serviceDate,
    ...(input.payment.status === "paid"
      ? { paidOn: input.payment.date }
      : { dueDate: input.payment.date }),
    currency: input.currency,
    variableSymbol: input.variableSymbol?.trim() ?? null,
    lines: input.lines.map((line) => ({
      description: line.description.trim(),
      price: BigDecimal.format(
        BigDecimal.normalize(BigDecimal.fromStringUnsafe(line.price))
      ),
    })),
    provenance: {
      source: provenance.source,
      actor: provenance.actor.trim(),
    },
  });

const getNormalizedCustomerDetails = (
  details: AdministrationInvoiceCustomerDetailsType
) => {
  const common = {
    email: details.email.trim(),
    phone: details.phone?.trim() ?? null,
    address: {
      line1: details.address.line1.trim(),
      line2: details.address.line2?.trim() ?? null,
      city: details.address.city.trim(),
      postalCode: details.address.postalCode.trim(),
      country: details.address.country.trim(),
    },
  };
  return details.kind === "business"
    ? {
        ...common,
        kind: details.kind,
        companyName: details.companyName.trim(),
        companyId: details.companyId.trim(),
        vatId: details.vatId?.trim() ?? null,
        firstName: details.firstName?.trim() ?? null,
        lastName: details.lastName?.trim() ?? null,
      }
    : {
        ...common,
        kind: details.kind,
        firstName: details.firstName.trim(),
        lastName: details.lastName.trim(),
      };
};

/** The administration path of one of an invoice's documents. */
const invoiceAdministrationPath = (
  invoiceId: string,
  document: "pdf" | "corrective-document"
): AdministrationHref =>
  `/admin/invoices/${encodeURIComponent(invoiceId)}/${document}`;
