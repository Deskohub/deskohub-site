import {
  type DotyposCustomerId,
  type DotyposReservation,
  type DotyposReservationId,
  DotyposService,
  type DotyposTable,
} from "@deskohub/dotypos";
import type {
  AdministrationReservationFamily,
  AdministrationReservationListStatusFilter,
  AdministrationReservationPaymentFactsType,
  AdministrationReservationSort,
  AdministrationReservationSortDirection,
  AdministrationReservationWithdrawalType,
} from "@deskohub/workspace-admin-api";
import {
  type AdministrationBookingSummary,
  type AdministrationPaymentAttempt,
  type AdministrationReadCore,
  type AdministrationReservationSummary,
  findBookingTable,
  getReservationProductLabel,
  type LiveReservationDetails,
  latePaymentRecoverySelection,
  nexiLatePaymentAttempt,
  type SafePaymentAttemptRow,
  type SafeReservationRow,
  safePaymentAttemptSelection,
  safeReservationSelection,
  toAdministrationPaymentAttempt,
  toBookingSummary,
  toIsoString,
  toReservationSummary,
} from "@deskohub/workspace-backend/features/administration/administration-read-core";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  type AdministrationCustomerName,
  unnamedCustomerDisplayName,
} from "@deskohub/workspace-domain/features/administration/customer-name";
import {
  getAdministrationExternalOrderPageIds,
  getAdministrationPagination,
} from "@deskohub/workspace-domain/features/administration/listing";
import type { AdministrationPaymentTimelineEvent } from "@deskohub/workspace-domain/features/administration/payment-timeline-copy";
import {
  degradeProviderRead,
  failProviderRead,
  type ProviderReadPolicy,
  recoverProviderRead,
} from "@deskohub/workspace-domain/features/administration/provider-read-policy";
import { getAdministrationReservationDateRange } from "@deskohub/workspace-domain/features/administration/reservation-date-range";
import { getUniqueReservationId } from "@deskohub/workspace-domain/features/administration/reservation-lookup";
import { getAdministrationReservationProduct } from "@deskohub/workspace-domain/features/administration/reservation-product";
import type { AdministrationReservationTimelineEvent } from "@deskohub/workspace-domain/features/administration/reservation-timeline";
import type {
  CheckoutSessionKey,
  PaymentAttemptId,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { workspaceCoworkTiers } from "@deskohub/workspace-domain/features/checkout/product-catalog";
import type { DiscountApplicationId } from "@deskohub/workspace-domain/features/discounts/persistence-contracts";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  getReservationAccessName,
  getRestoredReservationAccess,
} from "@deskohub/workspace-domain/features/reservation-access/reservation-access";
import { passControlFlowThrough } from "@deskohub/workspace-domain/shared/backend/control-flow-passthrough";
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { DateTime, Effect, Option } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import { equalsAny } from "../../db/equals-any";
import {
  contractWithdrawals,
  discountApplications,
  latePaymentRecoveries,
  legalEvidenceEvents,
  paymentAttempts,
  reservationAccessGrants,
  webhookEvents,
  workspaceReservations,
} from "../../db/schema";
import {
  isCustomerOwnAuthor,
  ReservationAuthorDirectory,
} from "../account/backend/reservation-author-directory.service";
import { RestoredInvoicePlans } from "../accounting/backend/restored-invoice-plan";
import {
  isInvoiceReplacedOnRestoration,
  type ReservationInvoiceStanding,
  readReservationInvoiceStanding,
} from "../accounting/reservation-invoice-standing";
import type { UnsettledPaymentProblem } from "../checkout/backend/repositories/unsettled-provider-money";
import { decodeBookedReservation } from "../reservation/backend/booked-reservation";
import {
  asksCancelledInTime,
  isByEndOfDay,
  isWorkspaceCancelling,
} from "../reservation/backend/dotypos-cancellation";
import { loadEarlySetupDetails } from "../reservation/backend/early-setup-details";
import { readReservationPaymentFacts } from "../reservation/backend/reservation-payment-facts";
import { StoredReservationDetails } from "../reservation/backend/stored-reservation-details";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { getDotyposReservationAccessTiming } from "../reservation/backend/workspace-reservation.service";
import { isFulfilledReservation } from "../reservation/fulfilled-reservation";
import { canCancelReservation } from "../reservation/reservation-cancellation-policy";
import { toContractWithdrawal } from "../withdrawal/backend/withdrawal.repository";
import { toAdministrationWithdrawal } from "./administration-withdrawal";
import { AdministrationCustomerDirectory } from "./customer-directory.service";
import { nameAdministrationCustomer } from "./customer-identity";
import { buildLatePaymentRecoveryTimeline } from "./late-payment-timeline";
import {
  type AdministrationOrder,
  PaymentAdministrationService,
} from "./payment-administration.service";
import {
  buildPaymentAttemptTimeline,
  getOrderTimeline,
} from "./payment-timeline";
import {
  mergeReservationHistory,
  PostHogReservationHistory,
} from "./posthog-reservation-history";
import {
  getEarlySetupOrderCandidates,
  getReservationDate,
  sortByBookedStart,
} from "./reservation-booked-date";
import { getReservationFactsVersion } from "./reservation-facts-version";
import { getReservationLookupConditions } from "./reservation-lookup-conditions";
import {
  type AdministrationReservationOperatorNotice,
  getReservationOperatorNotice,
} from "./reservation-notices";
import {
  getRestorationRefund,
  type RestorationRefundedPayment,
} from "./reservation-restoration-refund";
import {
  canRestoreReservation,
  getAdministrationReservationLifecycle,
} from "./reservation-status";
import {
  reservationStatusCondition,
  reservationStatusLabel,
} from "./reservation-status-condition";

const reservationPageSize = 24;

/**
 * The reservation list's criteria. `status` is how far a reservation got, or
 * one of the work queues staff act on (`reservationStatusCondition`).
 */
export type AdministrationReservationListInput = {
  readonly customerId?: DotyposCustomerId;
  readonly date?: string;
  readonly direction?: AdministrationReservationSortDirection;
  readonly from?: string;
  readonly page?: number;
  readonly sort?: AdministrationReservationSort;
  readonly status?: AdministrationReservationListStatusFilter;
  readonly to?: string;
  readonly type?: AdministrationReservationFamily;
};

export type ReservationListInput = AdministrationReservationListInput & {
  readonly includePassDays?: boolean;
  readonly pageSize?: number;
};

/** The list filters and order of a reservation export, which has no pages. */
export type AdministrationReservationExportInput = Omit<
  AdministrationReservationListInput,
  "page"
> & { readonly includePassDays?: boolean };

export type AdministrationReservationPage = {
  readonly items: readonly AdministrationReservationSummary[];
  readonly page: number;
  readonly pageCount: number;
  readonly total: number;
};

type AdministrationDiscountApplication = {
  readonly id: DiscountApplicationId;
  readonly label: string;
  readonly amount: {
    readonly value: number;
    readonly exponent: number;
    readonly currency: string;
  };
};

export type AdministrationTimelineItem = {
  readonly id: string;
  /** What happened, for the Admin UI's localized copy. */
  readonly event:
    | AdministrationReservationTimelineEvent
    | AdministrationPaymentTimelineEvent;
  /** English copy the administration API shows. */
  readonly title: string;
  readonly description: string;
  readonly occurredAt: string;
  readonly tone: "neutral" | "positive" | "warning";
  /** A fragment that links to the entry's record on the same page. */
  readonly href?: `#${string}`;
};

/**
 * The customer account that made a reservation for someone else. A deleted
 * author shows nothing but the fact. An unavailable author could not be read,
 * so the screen doesn't imply the customer booked it themselves.
 */
type AdministrationReservationAuthor =
  | (AdministrationCustomerName & {
      readonly kind: "account";
      /** The author's own linked Dotypos customer, which names them. */
      readonly customerId: DotyposCustomerId | null;
      /** The author's login email; empty when their customer is deleted or expired. */
      readonly email: string;
    })
  | { readonly kind: "deleted" }
  | { readonly kind: "unavailable" };

/** What restoring a cancelled reservation would do, for the operator to confirm. */
type AdministrationReservationRestoration = {
  /** The cancellation email reached the customer, so a restoration email can follow. */
  readonly cancellationEmailRecorded: boolean;
  /** The reservation hasn't ended, so restoring issues a new access code. */
  readonly issuesNewAccess: boolean;
  /**
   * The reservation's invoice was cancelled with it, so restoring issues and
   * sends a new one; the cancelled invoice and its credit note stay.
   */
  readonly issuesNewInvoice: boolean;
  /** Restoring clears a refund still awaiting Nexi; it is no longer owed. */
  readonly clearsRefundRequirement: boolean;
  /** What Nexi already refunded. The refund stays; the operator acknowledges it. */
  readonly refundedPayment: RestorationRefundedPayment | null;
};

export type AdministrationReservationDetail = {
  /** Absent when the reservation is authorless or the customer booked it. */
  readonly author: AdministrationReservationAuthor | null;
  readonly canCancel: boolean;
  /**
   * The cancellation staff made only in Dotypos, which cancelling finishes.
   * Null unless `canCancel` and Dotypos holds the booking as cancelled.
   */
  readonly dotyposCancellation: {
    readonly bookingUpdatedAt: string | null;
    readonly asksCancelledInTime: boolean;
  } | null;
  /** The customer's online withdrawal from the reservation, once submitted. */
  readonly withdrawal: AdministrationReservationWithdrawalType | null;
  readonly canRestore: boolean;
  /** Null unless `canRestore`. */
  readonly restoration: AdministrationReservationRestoration | null;
  /**
   * What a restore of this reservation still owes its customer; running the
   * restore again settles it. Null when nothing is.
   */
  readonly restorationOwed: {
    /** The customer was told about the cancellation, not about the restore. */
    readonly email: boolean;
    readonly invoice: boolean;
  } | null;
  /**
   * How the booking was paid, and what a cancellation owes back or a restore
   * finds; null from a backend that predates it.
   */
  readonly paymentFacts: AdministrationReservationPaymentFactsType | null;
  /**
   * Stands for the customer, product, time and payment facts read here, which
   * a cancellation or restore sends back; null from a backend that predates it.
   */
  readonly factsVersion: string | null;
  /** The reservation's latest invoice; `null` without one. */
  readonly invoice: ReservationInvoiceStanding | null;
  readonly reservation: AdministrationReservationSummary;
  readonly booking: AdministrationBookingSummary | null;
  readonly lifecycle: ReturnType<typeof getAdministrationReservationLifecycle>;
  readonly operatorNotice: AdministrationReservationOperatorNotice | null;
  /** Payments that ended unpaid while Nexi still holds money of theirs. */
  readonly unsettledPayments: readonly {
    readonly paymentAttemptId: PaymentAttemptId;
    readonly problem: UnsettledPaymentProblem;
  }[];
  readonly timeline: readonly AdministrationTimelineItem[];
  readonly paymentAttempts: readonly AdministrationPaymentAttempt[];
  readonly orders: readonly AdministrationOrder[];
  readonly discounts: readonly AdministrationDiscountApplication[];
  readonly accessGrant: AdministrationReservationAccessGrant | null;
  readonly otherCustomerReservations: readonly AdministrationReservationSummary[];
  readonly sameDateReservations: readonly AdministrationReservationSummary[];
  readonly references: {
    readonly workspaceReservationId: WorkspaceReservationId;
    readonly dotyposReservationId: DotyposReservationId | null;
    readonly customerId: DotyposCustomerId;
  };
};

export type AdministrationReservationAccessGrant = {
  readonly id: string;
  readonly state:
    | "pending"
    | "provisioning"
    | "issued"
    | "expired"
    | "uncertain"
    | "failed";
  readonly provider: string;
  readonly credentialType: string;
  readonly deviceId: string;
  readonly providerCredentialId: string | null;
  readonly accessName: string;
  readonly scheduledStartsAt: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly provisioningStartedAt: string | null;
  readonly issuedAt: string | null;
  readonly failedAt: string | null;
  readonly failureCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
};

/** The booking of a reservation's live Dotypos details, if it has one. */
const toLinkedBookingSummary = ({
  live,
  now,
  row,
  table,
}: {
  readonly live: LiveReservationDetails;
  readonly now: Date;
  readonly row: SafeReservationRow;
  readonly table: DotyposTable | null;
}) =>
  live.reservation && row.dotyposReservationId
    ? toBookingSummary({
        booking: { ...live.reservation, id: row.dotyposReservationId },
        customer: live.customer,
        now,
        row,
        table,
      })
    : null;

type AccessGrantInstantField =
  | "startsAt"
  | "endsAt"
  | "createdAt"
  | "updatedAt";

type AccessGrantOptionalInstantField =
  | "provisioningStartedAt"
  | "issuedAt"
  | "failedAt";

/** A reservation's access grant as Workspace stores it. */
type StoredReservationAccessGrant = Omit<
  AdministrationReservationAccessGrant,
  | "accessName"
  | "scheduledStartsAt"
  | AccessGrantInstantField
  | AccessGrantOptionalInstantField
> & {
  /** Null on grants created before names were stored. */
  readonly accessName: string | null;
} & {
  readonly [Field in AccessGrantInstantField]: Temporal.Instant;
} & {
  readonly [Field in AccessGrantOptionalInstantField]: Temporal.Instant | null;
};

const toNullableIsoString = (instant: Temporal.Instant | null) =>
  instant?.toString() ?? null;

const toAccessGrantDetail = (
  grant: StoredReservationAccessGrant,
  reservationId: WorkspaceReservationId
): AdministrationReservationAccessGrant => ({
  ...grant,
  accessName: getReservationAccessName({ ...grant, reservationId }),
  // The same instant as `startsAt`; released websites and dhw versions
  // require it.
  scheduledStartsAt: grant.startsAt.toString(),
  startsAt: grant.startsAt.toString(),
  endsAt: grant.endsAt.toString(),
  provisioningStartedAt: toNullableIsoString(grant.provisioningStartedAt),
  issuedAt: toNullableIsoString(grant.issuedAt),
  failedAt: toNullableIsoString(grant.failedAt),
  createdAt: grant.createdAt.toString(),
  updatedAt: grant.updatedAt.toString(),
});

/** Every product by the name the API lists it under, so the order matches. */
const reservationTypeSort = sql<string>`case ${StoredReservationDetails.kind}
  when 'cowork' then case ${StoredReservationDetails.property("cowork", "tier")}
    ${sql.join(
      workspaceCoworkTiers.map(
        (tier) =>
          sql`when ${tier} then ${getReservationProductLabel({ kind: "cowork", tier })}`
      ),
      sql` `
    )}
  end
  ${sql.join(
    (["meeting-room", "office", "table"] as const).map(
      (kind) => sql`when ${kind} then ${getReservationProductLabel({ kind })}`
    ),
    sql` `
  )}
end`;

const getReservationOrderBy = (input: {
  readonly direction?: AdministrationReservationSortDirection;
  readonly sort?: Exclude<AdministrationReservationSort, "date">;
}) => {
  const order = input.direction === "asc" ? asc : desc;
  const fields = {
    created: workspaceReservations.createdAt,
    reservation: reservationTypeSort,
    status: reservationStatusLabel,
  } as const;
  const field = fields[input.sort ?? "created"];
  return [order(field), order(workspaceReservations.id)] as const;
};

const buildTimeline = (row: SafeReservationRow) => {
  const items: AdministrationTimelineItem[] = [
    {
      id: "workflow-created",
      event: { source: "reservation", kind: "workflow_created" },
      title: "Checkout workflow created",
      description: "Deskohub created the local reservation workflow.",
      occurredAt: toIsoString(row.createdAt),
      tone: "neutral",
    },
  ];
  const add = (
    id: string,
    kind: AdministrationReservationTimelineEvent["kind"],
    title: string,
    description: string,
    occurredAt: Temporal.Instant | null,
    tone: AdministrationTimelineItem["tone"]
  ) => {
    if (occurredAt) {
      items.push({
        id,
        event: { source: "reservation", kind },
        title,
        description,
        occurredAt: toIsoString(occurredAt),
        tone,
      });
    }
  };
  add(
    "reservation-created",
    "reservation_held",
    "Reservation held",
    "The booking was held for the customer.",
    row.reservationCreatedAt,
    "neutral"
  );
  add(
    "payment-paid",
    "payment_recorded",
    "Payment recorded by Deskohub",
    "Deskohub verified the provider payment and marked the reservation paid.",
    row.paidAt,
    "positive"
  );
  add(
    "reservation-confirmed",
    "reservation_confirmed",
    "Reservation confirmed",
    "The reservation was confirmed.",
    row.reservationConfirmedAt,
    "positive"
  );
  add(
    "fulfilled",
    "access_delivered",
    "Customer access sent",
    "The customer confirmation was delivered.",
    row.fulfilledAt,
    "positive"
  );
  add(
    "fulfillment-failed",
    "confirmation_failed",
    "Customer confirmation failed",
    "The confirmation could not be completed.",
    row.fulfillmentFailedAt,
    "warning"
  );
  add(
    "hold-expired",
    "hold_expired",
    "Reservation hold expired",
    "The held reservation reached its expiry time.",
    // One that ended before Dotypos held it had no hold to expire.
    row.reservationCreatedAt && row.reservationHoldExpiredAt,
    "warning"
  );
  add(
    "cancelled",
    "hold_cancelled",
    "Reservation cancelled",
    "The held reservation was cancelled.",
    row.reservationCancelledAt,
    "warning"
  );
  return items.toSorted((left, right) =>
    left.occurredAt.localeCompare(right.occurredAt)
  );
};

/** The facts the reservation detail decides a restore from. */
type ReservationRestorationSource = {
  readonly accessGrant: Pick<StoredReservationAccessGrant, "state"> | null;
  readonly attemptRows: readonly SafePaymentAttemptRow[];
  readonly cancellationEmailSentAt: Temporal.Instant | null;
  readonly checkoutSessionKey: CheckoutSessionKey;
  readonly live: LiveReservationDetails;
  readonly row: SafeReservationRow;
};

/**
 * The access span of a reservation restorable apart from its checkout
 * session, from the span Dotypos holds, as the restore reads it. None when
 * Dotypos can't read the booking now, so the restore would fail now too.
 */
const loadRestorableAccess = ({
  live,
  row,
}: Pick<ReservationRestorationSource, "live" | "row">): Effect.Effect<
  Option.Option<{ readonly reservedUntil: Temporal.Instant }>
> =>
  Option.fromNullishOr(live.reservation).pipe(
    Option.filter(() =>
      canRestoreReservation(row, { hasActiveSuccessor: false })
    ),
    Option.match({
      onNone: () => Effect.succeedNone,
      onSome: (reservation) =>
        getDotyposReservationAccessTiming({
          reservationId: row.id,
          reservation: decodeBookedReservation(
            reservation,
            row.reservationDetails
          ),
        }).pipe(Effect.option),
    })
  );

const getReservationRestoration = (
  input: Pick<
    ReservationRestorationSource,
    "accessGrant" | "attemptRows" | "cancellationEmailSentAt"
  > & {
    readonly access: { readonly reservedUntil: Temporal.Instant };
    readonly now: Temporal.Instant;
  }
): Omit<AdministrationReservationRestoration, "issuesNewInvoice"> => ({
  cancellationEmailRecorded: input.cancellationEmailSentAt !== null,
  // An ended reservation needs no access; the grant state can't change that.
  issuesNewAccess:
    getRestoredReservationAccess(input.accessGrant, input.access, input.now) !==
    "not_needed",
  ...getRestorationRefund(input.attemptRows),
});

/**
 * The reservation list, export, detail and lookup reads of the administration.
 */
export const makeAdministrationReservationReads = Effect.fnUntraced(function* ({
  enrichRows,
  loadBookingTables,
  loadReservationRangeMap,
}: AdministrationReadCore) {
  const { db } = yield* WorkspaceDatabase;
  const dotypos = yield* DotyposService;
  const reservationHistory = yield* PostHogReservationHistory;
  const paymentAdministration = yield* PaymentAdministrationService;
  const reservationAuthors = yield* ReservationAuthorDirectory;
  const reservations = yield* WorkspaceReservationRepository;
  const customerDirectory = yield* AdministrationCustomerDirectory;
  const restoredInvoices = yield* RestoredInvoicePlans;

  /**
   * Whether restoring the reservation reissues its cancelled invoice, as
   * the restore plans it. An unreadable invoice or a failed read issues
   * none, so the preview promises none.
   */
  const isInvoiceReissuedOnRestore = (reservationId: WorkspaceReservationId) =>
    restoredInvoices.plan({ reservationId }).pipe(
      Effect.map((plan) => plan.kind === "reissue"),
      Effect.catch((cause) =>
        Effect.logWarning(
          "The restore preview could not read the reservation's cancelled invoice.",
          cause
        ).pipe(Effect.as(false))
      )
    );

  /**
   * Whether the restored reservation still misses the invoice it asked for at
   * payment, because paid fulfillment issues none for a cancelled booking. No
   * column says so: the request is sealed with the payment.
   */
  const isWithheldInvoiceOwed = Effect.fnUntraced(
    function* (row: SafeReservationRow) {
      const { activePaymentAttemptId, id, reservationState } = row;
      if (
        !activePaymentAttemptId ||
        reservationState !== "confirmed" ||
        !isFulfilledReservation(row) ||
        !(yield* reservations.findLastCancelledAt(id))
      ) {
        return false;
      }
      return yield* restoredInvoices.isRequestedAtPayment(
        activePaymentAttemptId
      );
    },
    Effect.catch((cause) =>
      Effect.logWarning(
        "The restored reservation's requested invoice could not be read.",
        cause
      ).pipe(Effect.as(false))
    )
  );

  const loadRestorationOwed = Effect.fnUntraced(function* (
    row: SafeReservationRow,
    latestInvoice: ReservationInvoiceStanding | null
  ) {
    const email = row.restorationEmailOwed;
    const invoice =
      row.restorationInvoiceOwed ||
      (latestInvoice === null && (yield* isWithheldInvoiceOwed(row)));
    return email || invoice ? { email, invoice } : null;
  });

  const loadLiveReservation = Effect.fn(
    "AdministrationService.loadLiveReservation"
  )((row: SafeReservationRow): Effect.Effect<LiveReservationDetails> => {
    const loadCustomer = dotypos.getCustomer(row.dotyposCustomerId).pipe(
      Effect.map(
        (customer): LiveReservationDetails => ({
          reservation: null,
          customer: Option.getOrNull(customer),
        })
      ),
      Effect.catch(
        passControlFlowThrough((cause) => {
          return Effect.logWarning("Live customer details unavailable", {
            cause,
            workspaceReservationId: row.id,
          }).pipe(Effect.as({ reservation: null, customer: null } as const));
        })
      )
    );

    if (!row.dotyposReservationId) return loadCustomer;

    return dotypos.getReservation(row.dotyposReservationId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => loadCustomer,
          onSome: ({ customer, reservation }) =>
            Effect.succeed<LiveReservationDetails>({
              customer,
              reservation,
            }),
        })
      ),
      Effect.catch(
        passControlFlowThrough((cause) => {
          return Effect.logWarning("Live booking details unavailable", {
            cause,
            workspaceReservationId: row.id,
          }).pipe(Effect.andThen(loadCustomer));
        })
      )
    );
  });

  const loadAuthor = Effect.fn("AdministrationService.loadAuthor")(
    function* (accountId: CustomerAccountId, customerId: DotyposCustomerId) {
      const author = (yield* reservationAuthors.describe([accountId])).get(
        accountId
      );
      if (!author) return { kind: "unavailable" } as const;
      if (isCustomerOwnAuthor(author, customerId)) return null;
      if (author.kind === "deleted") return { kind: "deleted" } as const;
      const customer = author.dotyposCustomerId
        ? (yield* customerDirectory.findMany([author.dotyposCustomerId])).get(
            author.dotyposCustomerId
          )
        : undefined;
      const name: AdministrationCustomerName =
        customer && author.dotyposCustomerId
          ? nameAdministrationCustomer(customer, yield* DateTime.nowAsDate)
          : {
              displayName: unnamedCustomerDisplayName,
              hasName: false,
              lifecycle: "active",
            };
      return {
        kind: "account",
        customerId: author.dotyposCustomerId,
        ...name,
        // An inactive customer's contacts are never shown. The contract
        // requires a string, so the login email becomes empty.
        email: name.lifecycle === "active" ? author.email : "",
      } as const;
    },
    (effect, accountId) =>
      effect.pipe(
        Effect.catch(
          passControlFlowThrough((cause) => {
            return Effect.logWarning("Reservation author unavailable", {
              cause,
              accountId,
            }).pipe(Effect.as({ kind: "unavailable" } as const));
          })
        )
      )
  );

  /**
   * The IDs of bookings given in Dotypos start order, earliest first, in
   * booked-start order in the direction. Early setup holds a meeting room
   * from before its booked start, so Dotypos start order can put it ahead
   * of a booking that starts in between.
   */
  const orderByBookedStart = Effect.fn(
    "AdministrationService.orderByBookedStart"
  )(function* (
    bookings: readonly (DotyposReservation & {
      readonly id: DotyposReservationId;
    })[],
    direction: AdministrationReservationExportInput["direction"]
  ) {
    const earlySetupDetails = yield* loadEarlySetupDetails(
      db,
      getEarlySetupOrderCandidates(bookings).map(({ id }) => id)
    );
    const ids = sortByBookedStart(bookings, earlySetupDetails).map(
      ({ id }) => id
    );
    return direction === "asc" ? ids : ids.toReversed();
  });

  const loadReservationDateOrder = Effect.fn(
    "AdministrationService.loadReservationDateOrder"
  )(function* <E>(
    input: AdministrationReservationExportInput,
    hasDateRange: boolean,
    dateReservations:
      | ReadonlyMap<DotyposReservationId, DotyposReservation>
      | null
      | undefined,
    policy: ProviderReadPolicy<E>
  ) {
    if (hasDateRange) {
      if (!dateReservations) return null;
      return yield* orderByBookedStart(
        [...dateReservations].map(([id, reservation]) => ({
          ...reservation,
          id,
        })),
        input.direction
      );
    }
    const bookings = yield* dotypos
      .listReservations({
        ...(input.customerId && { customerId: input.customerId }),
        order:
          input.direction === "asc"
            ? "startDateAscending"
            : "startDateDescending",
      })
      .pipe(
        Effect.catch(
          recoverProviderRead(
            policy,
            {
              message: "Reservation date sorting unavailable",
              source: "booking-dates",
            },
            null
          )
        )
      );
    if (!bookings) return null;
    // Dotypos ordered them in the requested direction.
    return yield* orderByBookedStart(
      input.direction === "asc" ? bookings : bookings.toReversed(),
      input.direction
    );
  });

  const countReservations = Effect.fn(
    "AdministrationService.countReservationsNeedingStaff"
  )(function* (queue: "needs_attention" | "needs_refund") {
    const [row] = yield* db
      .select({ value: count() })
      .from(workspaceReservations)
      .where(reservationStatusCondition(queue));
    return Number(row?.value ?? 0);
  });
  const countReservationsNeedingAttention = () =>
    countReservations("needs_attention");
  const countReservationsNeedingRefund = () =>
    countReservations("needs_refund");

  /**
   * The SQL condition of the list filters, with the Dotypos bookings that
   * decide date filtering and, for the date sort, the provider order.
   */
  const loadReservationListScope = Effect.fn(
    "AdministrationService.loadReservationListScope"
  )(function* <E = never>(
    input: AdministrationReservationExportInput,
    policy: ProviderReadPolicy<E> = degradeProviderRead
  ) {
    const dateRange = getAdministrationReservationDateRange(input);
    const dateReservations = yield* loadReservationRangeMap(dateRange, policy);
    const conditions: (SQL | undefined)[] = [
      input.includePassDays ? undefined : isNull(workspaceReservations.passId),
    ];
    if (input.customerId) {
      conditions.push(
        eq(workspaceReservations.dotyposCustomerId, input.customerId)
      );
    }
    if (input.status) conditions.push(reservationStatusCondition(input.status));
    if (input.type) {
      conditions.push(sql`${StoredReservationDetails.kind} = ${input.type}`);
    }
    if (dateRange) {
      const ids = dateReservations ? [...dateReservations.keys()] : [];
      conditions.push(
        ids.length > 0
          ? equalsAny(workspaceReservations.dotyposReservationId, ids)
          : sql`false`
      );
    }
    const orderedProviderIds =
      input.sort === "date"
        ? yield* loadReservationDateOrder(
            input,
            Boolean(dateRange),
            dateReservations,
            policy
          )
        : undefined;
    return {
      dateRange,
      dateReservations,
      orderedProviderIds,
      where: and(...conditions),
    };
  });

  /**
   * The matching rows in list order: one page of them, or every row when
   * no page is given.
   */
  const selectReservationListRows = Effect.fn(
    "AdministrationService.selectReservationListRows"
  )(function* ({
    direction,
    orderedProviderIds,
    page,
    sort,
    where,
  }: Pick<AdministrationReservationExportInput, "direction" | "sort"> & {
    readonly orderedProviderIds:
      | readonly DotyposReservationId[]
      | null
      | undefined;
    readonly page?: { readonly offset: number; readonly pageSize: number };
    readonly where: SQL | undefined;
  }) {
    if (orderedProviderIds) {
      const references = yield* db
        .select({
          id: workspaceReservations.id,
          externalId: workspaceReservations.dotyposReservationId,
        })
        .from(workspaceReservations)
        .where(where);
      const pageIds = getAdministrationExternalOrderPageIds({
        offset: page?.offset ?? 0,
        orderedExternalIds: orderedProviderIds,
        pageSize: page?.pageSize ?? references.length,
        references,
      });
      const pageRows =
        pageIds.length === 0
          ? []
          : yield* db
              .select(safeReservationSelection)
              .from(workspaceReservations)
              .where(equalsAny(workspaceReservations.id, pageIds))
              .pipe(Effect.flatMap(StoredReservationDetails.decodeRows));
      const rowById = new Map(pageRows.map((row) => [row.id, row]));
      return pageIds.flatMap((id) => {
        const row = rowById.get(id);
        return row ? [row] : [];
      });
    }
    const rows = db
      .select(safeReservationSelection)
      .from(workspaceReservations)
      .where(where)
      .orderBy(
        ...getReservationOrderBy({
          direction,
          sort: sort === "date" ? "created" : sort,
        })
      );
    const selected = yield* page
      ? rows.limit(page.pageSize).offset(page.offset)
      : rows;
    return yield* StoredReservationDetails.decodeRows(selected);
  });

  const listReservations = Effect.fn("AdministrationService.listReservations")(
    function* (input: ReservationListInput) {
      const pageSize = input.pageSize ?? reservationPageSize;
      const { dateRange, dateReservations, orderedProviderIds, where } =
        yield* loadReservationListScope(input);

      const countRows = yield* db
        .select({ value: count() })
        .from(workspaceReservations)
        .where(where);
      const total = Number(countRows[0]?.value ?? 0);
      const pagination = getAdministrationPagination({
        pageSize,
        requestedPage: input.page,
        total,
      });
      const rows = yield* selectReservationListRows({
        direction: input.direction,
        orderedProviderIds,
        page: { offset: pagination.offset, pageSize },
        sort: input.sort,
        where,
      });
      return {
        items: yield* enrichRows(rows, dateReservations ?? undefined),
        page: pagination.page,
        pageCount: pagination.pageCount,
        total,
        dateFilterUnavailable: Boolean(dateRange && dateReservations === null),
        dateSortUnavailable:
          input.sort === "date" && orderedProviderIds === null,
      };
    }
  );

  const exportReservations = Effect.fn(
    "AdministrationService.exportReservations"
  )(function* (input: AdministrationReservationExportInput) {
    const { dateReservations, orderedProviderIds, where } =
      yield* loadReservationListScope(input, failProviderRead);
    const rows = yield* selectReservationListRows({
      direction: input.direction,
      orderedProviderIds,
      sort: input.sort,
      where,
    });
    yield* Effect.annotateCurrentSpan({ reservationCount: rows.length });
    return yield* enrichRows(
      rows,
      dateReservations ?? undefined,
      failProviderRead
    );
  });

  /**
   * Up to four other Workspace reservations whose bookings Dotypos lists
   * on the live booking's date. A reservation without a live booking has
   * none.
   */
  const loadSameDateRows = Effect.fnUntraced(function* (
    row: SafeReservationRow,
    liveReservation: DotyposReservation | null
  ) {
    if (!liveReservation) return [];
    const date = getReservationDate(liveReservation, row.reservationDetails);
    const dateReservations = yield* loadReservationRangeMap({
      from: date,
      to: date,
    });
    const reservationIds = dateReservations
      ? [...dateReservations.keys()].filter(
          (reservationId) => reservationId !== row.dotyposReservationId
        )
      : [];
    if (reservationIds.length === 0) return [];
    return yield* db
      .select(safeReservationSelection)
      .from(workspaceReservations)
      .where(
        inArray(workspaceReservations.dotyposReservationId, reservationIds)
      )
      .orderBy(desc(workspaceReservations.updatedAt))
      .limit(4)
      .pipe(Effect.flatMap(StoredReservationDetails.decodeRows));
  });

  /**
   * What restoring the reservation would do, or null when it can't be
   * restored. Only a reservation restorable apart from its checkout
   * session needs the successor lookup.
   */
  const loadRestoration = Effect.fn("AdministrationService.loadRestoration")(
    (input: ReservationRestorationSource) =>
      loadRestorableAccess(input).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.succeed<Omit<
                AdministrationReservationRestoration,
                "issuesNewInvoice"
              > | null>(null),
            onSome: (access) =>
              reservations
                .findCurrentByCheckoutSessionKey(input.checkoutSessionKey)
                .pipe(
                  Effect.map((successor) =>
                    canRestoreReservation(input.row, {
                      hasActiveSuccessor: successor !== null,
                    })
                      ? getReservationRestoration({
                          ...input,
                          access,
                          now: Temporal.Now.instant(),
                        })
                      : null
                  )
                ),
          })
        )
      )
  );

  const getBookedDay = (...booking: Parameters<typeof getReservationDate>) =>
    Temporal.PlainDate.from(getReservationDate(...booking));

  /**
   * What finishing a cancellation made in Dotypos needs from staff. Reading
   * it records nothing, so a first sighting now counts from now.
   */
  const loadDotyposCancellation = Effect.fnUntraced(function* ({
    booking,
    now,
    row,
    seenAt,
  }: {
    readonly booking: DotyposReservation;
    readonly now: Temporal.Instant;
    readonly row: SafeReservationRow;
    readonly seenAt: Temporal.Instant | null;
  }) {
    const bookedDay = getBookedDay(booking, row.reservationDetails);
    return {
      bookingUpdatedAt: booking.versionDate ?? null,
      seenInTime: isByEndOfDay(seenAt ?? now, bookedDay),
      asksCancelledInTime: yield* asksCancelledInTime(db, {
        bookedDay,
        reservation: row,
        seenAt:
          seenAt ?? (isWorkspaceCancelling(row.reservationState) ? null : now),
      }),
    };
  });

  const loadReservation = Effect.fn("AdministrationService.loadReservation")(
    function* (id: WorkspaceReservationId) {
      const [reservationRow] = yield* db
        .select({
          ...safeReservationSelection,
          authorAccountId: workspaceReservations.authorAccountId,
          dotyposCancellationSeenAt:
            workspaceReservations.dotyposCancellationSeenAt,
          cancellationEmailSentAt:
            workspaceReservations.cancellationEmailSentAt,
          checkoutSessionKey: workspaceReservations.checkoutSessionKey,
        })
        .from(workspaceReservations)
        .where(eq(workspaceReservations.id, id))
        .limit(1)
        .pipe(Effect.flatMap(StoredReservationDetails.decodeRows));
      if (!reservationRow) return null;
      const {
        authorAccountId,
        cancellationEmailSentAt,
        checkoutSessionKey,
        dotyposCancellationSeenAt,
        ...row
      } = reservationRow;
      const { passId } = row;

      const {
        accessRows,
        applicationRows,
        attemptRows,
        author,
        history,
        recoveryRows,
        live,
        orders,
        otherRows,
        tables,
        withdrawalRows,
      } = yield* Effect.all(
        {
          withdrawalRows: db
            .select()
            .from(contractWithdrawals)
            .where(
              and(
                eq(contractWithdrawals.contractKind, "reservation"),
                eq(contractWithdrawals.contractId, row.id)
              )
            )
            .limit(1),
          accessRows: db
            .select({
              id: reservationAccessGrants.id,
              state: reservationAccessGrants.state,
              provider: reservationAccessGrants.provider,
              credentialType: reservationAccessGrants.credentialType,
              deviceId: reservationAccessGrants.deviceId,
              providerCredentialId:
                reservationAccessGrants.providerCredentialId,
              accessName: reservationAccessGrants.accessName,
              startsAt: reservationAccessGrants.accessStartsAt,
              endsAt: reservationAccessGrants.accessEndsAt,
              provisioningStartedAt:
                reservationAccessGrants.provisioningStartedAt,
              issuedAt: reservationAccessGrants.issuedAt,
              failedAt: reservationAccessGrants.failedAt,
              failureCode: reservationAccessGrants.failureCode,
              createdAt: reservationAccessGrants.createdAt,
              updatedAt: reservationAccessGrants.updatedAt,
            })
            .from(reservationAccessGrants)
            .where(eq(reservationAccessGrants.workspaceReservationId, row.id))
            .limit(1),
          applicationRows: db
            .select({
              id: discountApplications.id,
              label: discountApplications.label,
              staffLabel: discountApplications.staffLabel,
              appliedAmountValue: discountApplications.appliedAmountValue,
              appliedAmountExponent: discountApplications.appliedAmountExponent,
              appliedAmountCurrency: discountApplications.appliedAmountCurrency,
            })
            .from(discountApplications)
            .where(eq(discountApplications.workspaceReservationId, row.id))
            .orderBy(discountApplications.sequence),
          attemptRows: db
            .select(safePaymentAttemptSelection)
            .from(paymentAttempts)
            .where(eq(paymentAttempts.workspaceReservationId, row.id))
            .orderBy(paymentAttempts.createdAt),
          author: loadAuthor(authorAccountId, row.dotyposCustomerId),
          history: reservationHistory.load(row.id),
          recoveryRows: db
            .select(latePaymentRecoverySelection)
            .from(latePaymentRecoveries)
            .innerJoin(paymentAttempts, nexiLatePaymentAttempt)
            .where(eq(latePaymentRecoveries.workspaceReservationId, row.id))
            .orderBy(latePaymentRecoveries.createdAt),
          live: loadLiveReservation(row),
          orders: paymentAdministration.loadReservationOrders(row.id),
          tables: loadBookingTables(),
          otherRows: db
            .select(safeReservationSelection)
            .from(workspaceReservations)
            .where(
              and(
                eq(
                  workspaceReservations.dotyposCustomerId,
                  row.dotyposCustomerId
                ),
                sql`${workspaceReservations.id} <> ${row.id}`
              )
            )
            .orderBy(desc(workspaceReservations.updatedAt))
            .limit(4)
            .pipe(Effect.flatMap(StoredReservationDetails.decodeRows)),
        },
        { concurrency: 9 }
      );

      const sameDateRows = yield* loadSameDateRows(row, live.reservation);

      const now = yield* DateTime.nowAsDate;
      const [withdrawalRow] = withdrawalRows;
      const withdrawal = withdrawalRow
        ? toContractWithdrawal(withdrawalRow)
        : null;
      const canCancel =
        passId === null && withdrawal === null && canCancelReservation(row);
      const dotyposCancellation =
        canCancel && live.reservation?.status === "CANCELLED"
          ? yield* loadDotyposCancellation({
              booking: live.reservation,
              now: Temporal.Instant.fromEpochMilliseconds(now.getTime()),
              row,
              seenAt: dotyposCancellationSeenAt,
            })
          : null;

      const { otherCustomerReservations, paymentFacts, sameDateReservations } =
        yield* Effect.all(
          {
            otherCustomerReservations: enrichRows(otherRows),
            paymentFacts: readReservationPaymentFacts(db, {
              bookedDay:
                live.reservation &&
                getBookedDay(live.reservation, row.reservationDetails),
              dotyposCancellation: dotyposCancellation && {
                asks: dotyposCancellation.asksCancelledInTime,
                inTime: dotyposCancellation.seenInTime,
              },
              reservation: row,
            }),
            sameDateReservations: enrichRows(sameDateRows),
          },
          { concurrency: 3 }
        );

      const attempts = attemptRows.map(toAdministrationPaymentAttempt);
      const accessGrant = accessRows[0] ?? null;
      const invoice = yield* readReservationInvoiceStanding(db, row.id);
      const restoration = passId
        ? null
        : yield* loadRestoration({
            accessGrant,
            attemptRows,
            cancellationEmailSentAt,
            checkoutSessionKey,
            live,
            row,
          });

      return {
        author,
        reservation: toReservationSummary({
          attemptRows,
          latestPayment: attempts.at(-1) ?? null,
          live,
          now,
          row,
          withdrawal: withdrawal ?? undefined,
        }),
        booking: toLinkedBookingSummary({
          live,
          now,
          row,
          table: findBookingTable(tables, live.reservation?._tableId),
        }),
        lifecycle: getAdministrationReservationLifecycle({
          ...row,
          dotyposStatus: live.reservation?.status,
        }),
        operatorNotice: getReservationOperatorNotice(row, {
          nexiRecoveryState: recoveryRows.at(-1)?.state,
        }),
        timeline: mergeReservationHistory({
          durable: [
            ...buildTimeline(row),
            ...buildPaymentAttemptTimeline(attempts, orders),
            ...buildLatePaymentRecoveryTimeline(recoveryRows),
            ...getOrderTimeline(orders),
          ],
          history,
        }),
        unsettledPayments: attemptRows.flatMap(({ id, unsettledProblem }) =>
          unsettledProblem
            ? [{ paymentAttemptId: id, problem: unsettledProblem }]
            : []
        ),
        paymentAttempts: attempts,
        orders,
        discounts: applicationRows.map((application) => ({
          id: application.id,
          label: application.staffLabel ?? application.label,
          amount: {
            value: application.appliedAmountValue,
            exponent: application.appliedAmountExponent,
            currency: application.appliedAmountCurrency,
          },
        })),
        accessGrant: accessGrant && toAccessGrantDetail(accessGrant, row.id),
        otherCustomerReservations,
        sameDateReservations,
        references: {
          workspaceReservationId: row.id,
          dotyposReservationId: row.dotyposReservationId,
          customerId: row.dotyposCustomerId,
        },
        canCancel,
        dotyposCancellation: dotyposCancellation && {
          asksCancelledInTime: dotyposCancellation.asksCancelledInTime,
          bookingUpdatedAt: dotyposCancellation.bookingUpdatedAt,
        },
        paymentFacts,
        factsVersion: getReservationFactsVersion({
          customer: live.customer,
          interval:
            live.reservation &&
            Option.getOrNull(
              decodeBookedReservation(live.reservation, row.reservationDetails)
                .interval
            ),
          now,
          paymentFacts,
          reservationDetails: row.reservationDetails,
        }),
        withdrawal: withdrawal && toAdministrationWithdrawal(withdrawal),
        canRestore: restoration !== null,
        restoration: restoration && {
          ...restoration,
          issuesNewInvoice:
            isInvoiceReplacedOnRestoration(invoice) &&
            (yield* isInvoiceReissuedOnRestore(row.id)),
        },
        restorationOwed: passId
          ? null
          : yield* loadRestorationOwed(row, invoice),
        invoice,
      } satisfies AdministrationReservationDetail;
    }
  );

  const findReservationId = Effect.fn(
    "AdministrationService.findReservationId"
  )(function* (identifier: string) {
    const conditions = getReservationLookupConditions(identifier);
    const {
      applicationRows,
      evidenceRows,
      paymentRows,
      reservationRows,
      webhookRows,
    } = yield* Effect.all(
      {
        reservationRows: db
          .selectDistinct({ reservationId: workspaceReservations.id })
          .from(workspaceReservations)
          .where(conditions.reservations)
          .limit(2),
        paymentRows: db
          .selectDistinct({
            reservationId: paymentAttempts.workspaceReservationId,
          })
          .from(paymentAttempts)
          .where(conditions.paymentAttempts)
          .limit(2),
        applicationRows: db
          .selectDistinct({
            reservationId: discountApplications.workspaceReservationId,
          })
          .from(discountApplications)
          .where(conditions.discountApplications)
          .limit(2),
        evidenceRows: db
          .selectDistinct({
            reservationId: legalEvidenceEvents.workspaceReservationId,
          })
          .from(legalEvidenceEvents)
          .where(conditions.legalEvidenceEvents)
          .limit(2),
        webhookRows: db
          .selectDistinct({
            reservationId: paymentAttempts.workspaceReservationId,
          })
          .from(webhookEvents)
          .innerJoin(
            paymentAttempts,
            or(
              eq(webhookEvents.paymentAttemptId, paymentAttempts.id),
              and(
                eq(webhookEvents.provider, paymentAttempts.provider),
                eq(
                  webhookEvents.providerOrderId,
                  paymentAttempts.providerOrderId
                )
              )
            )
          )
          .where(conditions.webhookEvents)
          .limit(2),
      },
      { concurrency: 5 }
    );

    return getUniqueReservationId([
      ...reservationRows.map(({ reservationId }) => reservationId),
      ...paymentRows.map(({ reservationId }) => reservationId),
      ...applicationRows.map(({ reservationId }) => reservationId),
      ...evidenceRows.map(({ reservationId }) => reservationId),
      ...webhookRows.map(({ reservationId }) => reservationId),
    ]);
  });

  const loadReservationProduct = Effect.fn(
    "AdministrationService.loadReservationProduct"
  )(function* (id: WorkspaceReservationId) {
    const [row] = yield* db
      .select({
        id: workspaceReservations.id,
        reservationDetails: workspaceReservations.reservationDetails,
      })
      .from(workspaceReservations)
      .where(eq(workspaceReservations.id, id))
      .limit(1)
      .pipe(Effect.flatMap(StoredReservationDetails.decodeRows));
    return row
      ? getAdministrationReservationProduct(row.reservationDetails)
      : null;
  });

  return {
    countReservationsNeedingAttention,
    countReservationsNeedingRefund,
    listReservations,
    exportReservations,
    loadReservation,
    loadReservationProduct,
    findReservationId,
  };
});
