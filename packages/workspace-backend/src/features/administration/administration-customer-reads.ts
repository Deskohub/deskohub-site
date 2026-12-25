import {
  type DotyposCustomerId,
  type DotyposReservation,
  type DotyposReservationId,
  DotyposService,
} from "@deskohub/dotypos";
import { getAdministrationPagination } from "@deskohub/workspace-domain/features/administration/listing";
import {
  degradeProviderRead,
  failProviderRead,
  type ProviderReadPolicy,
} from "@deskohub/workspace-domain/features/administration/provider-read-policy";
import {
  type AdministrationReservationDateRange,
  getAdministrationReservationDateRange,
} from "@deskohub/workspace-domain/features/administration/reservation-date-range";
import {
  type AdministrationReservationProduct,
  getAdministrationReservationProduct,
} from "@deskohub/workspace-domain/features/administration/reservation-product";
import {
  type WorkspaceCoworkProductTier,
  workspaceCoworkTiers,
} from "@deskohub/workspace-domain/features/checkout/product-catalog";
import type { MarketingConsentStatus } from "@deskohub/workspace-domain/features/legal/marketing-consent-status";
import type { WorkspaceReservationKind } from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import { passControlFlowThrough } from "@deskohub/workspace-domain/shared/backend/control-flow-passthrough";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  inArray,
  max,
  notInArray,
  type SQL,
  sql,
  sum,
} from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { DateTime, Effect, Schema } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../db/database.service";
import { equalsAny } from "../../db/equals-any";
import {
  customerMarketingConsents,
  discountApplications,
  orders,
  paymentAttempts,
  workspaceReservations,
} from "../../db/schema";
import { marketingConsentState } from "../legal/backend/marketing-consent-ledger";
import { StoredReservationDetails } from "../reservation/backend/stored-reservation-details";
import type { AdministrationReadCore } from "./administration-read-core";
import {
  type AdministrationCustomerSummary,
  type AdministrationPaymentAttempt,
  type AdministrationReservationActivity,
  type AdministrationReservationActivityDate,
  type AdministrationReservationSummary,
  type AdministrationSortDirection,
  excludeReservationFamily,
  getReservationActivityRange,
  getReservationProductLabel,
  getReservationTypeLabel,
  type ReservationFamilyExclusion,
  type SafeReservationRow,
  safePaymentAttemptSelection,
  safeReservationSelection,
  toAdministrationPaymentAttempt,
  toIsoString,
} from "./administration-read-core";
import { AdministrationCustomerDirectory } from "./customer-directory.service";
import { describeAdministrationCustomer } from "./customer-identity";
import {
  getAdministrationReservationHeldRangeBounds,
  getReservationDate,
  isAdministrationDateInRange,
} from "./reservation-booked-date";
import { isCompletedReservation } from "./reservation-status";
import { successfulReservationCondition } from "./reservation-status-condition";

const customerPageSize = 24;
const customerReservationPageSize = 10;
const customerActivityReservationLimit = 24;
const customerActivityTransactionLimit = 50;

export type CustomerReservationsInput = ReservationFamilyExclusion & {
  readonly customerId: DotyposCustomerId;
  readonly page?: number;
};

/**
 * The criteria of the customer list, which holds everyone with a reservation
 * or a paid pass order. `from` and `to` are inclusive Workspace
 * calendar dates: a customer belongs to the list only with a successful
 * reservation whose booking starts in the range. `marketingConsent` keeps
 * customers in that current consent state.
 */
export type AdministrationCustomerListInput = {
  readonly direction?: AdministrationSortDirection;
  readonly from?: string;
  readonly marketingConsent?: MarketingConsentStatus;
  readonly page?: number;
  readonly sort?: AdministrationCustomerSort;
  readonly to?: string;
};

/** The list filters and order of a customer export, which has no pages. */
export type AdministrationCustomerExportInput = Omit<
  AdministrationCustomerListInput,
  "page"
>;

type AdministrationCustomerSort = "reservations" | "activity";

export type AdministrationCustomerTransaction = {
  readonly attempt: AdministrationPaymentAttempt;
  readonly reservation: Pick<
    AdministrationReservationSummary,
    "id" | "typeLabel"
  > & {
    /** The booked product; the Admin UI names it in the operator's language. */
    readonly product: AdministrationReservationProduct;
  };
};

export type AdministrationCustomerMarketingConsent = {
  readonly documentHash: string;
  readonly locale: string;
  readonly grantedAt: string;
  readonly withdrawnAt: string | null;
};

export type AdministrationCustomerActivity = {
  readonly reservations: readonly AdministrationReservationSummary[];
  readonly reservationHistoryTruncated: boolean;
  readonly transactions: readonly AdministrationCustomerTransaction[];
  readonly transactionHistoryTruncated: boolean;
  readonly stats: {
    readonly reservationCount: number;
    readonly favoriteProduct: string | null;
    /** The product behind `favoriteProduct`, which the Admin UI names. */
    readonly favoriteReservationProduct: AdministrationReservationProduct | null;
    readonly revenue: readonly Money[];
    readonly discountSavings: readonly Money[];
  };
  readonly marketingConsent: AdministrationCustomerMarketingConsent | null;
};

export type AdministrationCustomerReservationActivity =
  AdministrationReservationActivity<
    AdministrationReservationActivityDate & {
      readonly category: AdministrationCustomerReservationActivityCategory;
    }
  >;

export type AdministrationCustomerReservationActivityCategory =
  | `cowork-${WorkspaceCoworkProductTier}`
  | Exclude<WorkspaceReservationKind, "cowork">;

const customerReservationActivityCategoryPriority = {
  "cowork-open-space": 0,
  "cowork-reserved-desk": 1,
  "cowork-basic": 0,
  "cowork-plus": 1,
  "cowork-profi": 2,
  table: 3,
  "meeting-room": 4,
  office: 5,
} satisfies Record<AdministrationCustomerReservationActivityCategory, number>;

const toMoneyTotals = (
  rows: readonly {
    readonly value: string | null;
    readonly exponent: number;
    readonly currency: string;
  }[]
): readonly Money[] =>
  rows
    .map((row) => ({ ...row, value: Number(row.value ?? 0) }))
    .toSorted((left, right) => left.currency.localeCompare(right.currency));

const isWorkspaceCoworkProductTier = Schema.is(
  Schema.Literals(workspaceCoworkTiers)
);

const getFavoriteReservationProduct = (
  row:
    | { readonly kind: string | null; readonly tier: string | null }
    | undefined
): AdministrationReservationProduct | null => {
  if (
    row?.kind === "meeting-room" ||
    row?.kind === "office" ||
    row?.kind === "table"
  ) {
    return { kind: row.kind };
  }
  return row?.tier && isWorkspaceCoworkProductTier(row.tier)
    ? { kind: "cowork", tier: row.tier }
    : null;
};

const toCustomerMarketingConsent = (
  row:
    | (Omit<
        AdministrationCustomerMarketingConsent,
        "grantedAt" | "withdrawnAt"
      > & {
        readonly grantedAt: Temporal.Instant;
        readonly withdrawnAt: Temporal.Instant | null;
      })
    | undefined
): AdministrationCustomerMarketingConsent | null =>
  row
    ? {
        ...row,
        grantedAt: toIsoString(row.grantedAt),
        withdrawnAt: row.withdrawnAt ? toIsoString(row.withdrawnAt) : null,
      }
    : null;

/**
 * Everything that puts a customer on the customer list: one row per
 * reservation and per paid pass order. A pass order counts as activity when it
 * was paid, but never as a reservation.
 */
const customerListEntries = (db: WorkspaceDatabaseClient) =>
  db
    .select({
      customerId: workspaceReservations.dotyposCustomerId,
      isSuccessfulReservation:
        sql<boolean>`${successfulReservationCondition}`.as(
          "is_successful_reservation"
        ),
      // The nightly retries of an unpaid hold's cancellation aren't activity.
      activityAt:
        sql`case when ${workspaceReservations.reservationState} in ('cancelling', 'cancellation_failed')
          and ${workspaceReservations.reservationConfirmedAt} is null
          and ${workspaceReservations.paymentState} <> 'paid'
          then coalesce(${workspaceReservations.reservationHoldExpiresAt}, ${workspaceReservations.updatedAt})
          else ${workspaceReservations.updatedAt} end`
          .mapWith(workspaceReservations.updatedAt)
          .as("activity_at"),
    })
    .from(workspaceReservations)
    .unionAll(
      db
        .select({
          customerId: orders.dotyposCustomerId,
          isSuccessfulReservation: sql<boolean>`false`.as(
            "is_successful_reservation"
          ),
          activityAt: sql<Temporal.Instant>`${orders.paidAt}`.as("activity_at"),
        })
        .from(orders)
        .where(
          and(eq(orders.kind, "pass-purchase"), eq(orders.paymentState, "paid"))
        )
    )
    .as("customer_list_entries");

/**
 * The customers who have a successful reservation among the given Dotypos
 * bookings. It selects customers, not entries, so their aggregates keep their
 * full history.
 */
const hasSuccessfulReservationAmong = (
  customerId: AnyPgColumn<{ data: DotyposCustomerId }>,
  reservationIds: readonly DotyposReservationId[]
): SQL =>
  reservationIds.length === 0
    ? sql`false`
    : sql`${customerId} in (
        select ${workspaceReservations.dotyposCustomerId}
        from ${workspaceReservations}
        where ${and(
          equalsAny(workspaceReservations.dotyposReservationId, reservationIds),
          successfulReservationCondition
        )}
      )`;

export const makeAdministrationCustomerReads = Effect.fnUntraced(function* ({
  enrichRows,
  loadReservationRangeMap,
}: AdministrationReadCore) {
  const { db } = yield* WorkspaceDatabase;
  const dotypos = yield* DotyposService;
  const customerDirectory = yield* AdministrationCustomerDirectory;

  const listEntries = customerListEntries(db);
  /**
   * The listed customer's current marketing consent state. The list filters
   * and displays this one definition, so both always agree.
   */
  const customerMarketingConsentState = marketingConsentState(
    listEntries.customerId
  );
  const successfulReservationCount =
    sql<number>`count(*) filter (where ${listEntries.isSuccessfulReservation})`.mapWith(
      Number
    );

  /**
   * The customer list's filter. A booking-date range Dotypos can't answer
   * selects no customers and reports `dateFilterUnavailable`, so the list
   * never broadens to customers outside the range.
   */
  const getCustomerListFilter = Effect.fn(
    "AdministrationService.getCustomerListFilter"
  )(function* <E = never>(
    input: AdministrationCustomerExportInput,
    policy: ProviderReadPolicy<E> = degradeProviderRead
  ) {
    const dateRange = getAdministrationReservationDateRange({
      from: input.from,
      to: input.to,
    });
    const dateReservations = yield* loadReservationRangeMap(dateRange, policy);
    const conditions: SQL[] = [];
    if (dateRange) {
      // A booking Dotypos cancelled doesn't count, even when Deskohub
      // still records it as fulfilled.
      conditions.push(
        hasSuccessfulReservationAmong(
          listEntries.customerId,
          [...(dateReservations ?? [])].flatMap(([id, reservation]) =>
            reservation.status === "CANCELLED" ? [] : [id]
          )
        )
      );
    }
    if (input.marketingConsent) {
      conditions.push(
        sql`${customerMarketingConsentState} = ${input.marketingConsent}`
      );
    }
    return {
      dateFilterUnavailable: Boolean(dateRange && !dateReservations),
      where: conditions.length > 0 ? and(...conditions) : undefined,
    };
  });

  /**
   * One row per customer matching `where`, in the list's sort order, with
   * full-history aggregates. Callers add paging.
   */
  const selectCustomerSummaryRows = (
    input: Pick<AdministrationCustomerListInput, "direction" | "sort">,
    where: SQL | undefined
  ) => {
    const lastActivityAt = max(listEntries.activityAt).mapWith(
      workspaceReservations.updatedAt
    );
    const order = input.direction === "asc" ? asc : desc;
    return db
      .select({
        customerId: listEntries.customerId,
        marketingConsent: customerMarketingConsentState,
        reservationCount: successfulReservationCount,
        lastActivityAt,
      })
      .from(listEntries)
      .where(where)
      .groupBy(listEntries.customerId)
      .orderBy(
        order(
          input.sort === "reservations"
            ? successfulReservationCount
            : lastActivityAt
        ),
        asc(listEntries.customerId)
      );
  };

  const toCustomerSummaries = Effect.fn(
    "AdministrationService.toCustomerSummaries"
  )(function* <E = never>(
    rows: readonly {
      readonly customerId: DotyposCustomerId;
      readonly marketingConsent: MarketingConsentStatus;
      readonly reservationCount: number;
      readonly lastActivityAt: Temporal.Instant | null;
    }[],
    policy: ProviderReadPolicy<E> = degradeProviderRead
  ) {
    const customersById = yield* customerDirectory.findMany(
      rows.map(({ customerId }) => customerId),
      policy
    );
    const now = yield* DateTime.nowAsDate;
    return rows.map((row): AdministrationCustomerSummary => {
      const customer = customersById.get(row.customerId);
      return {
        customer: customer
          ? describeAdministrationCustomer(customer, now)
          : null,
        customerId: row.customerId,
        marketingConsent: row.marketingConsent,
        reservationCount: Number(row.reservationCount),
        lastActivityAt: row.lastActivityAt
          ? toIsoString(row.lastActivityAt)
          : Temporal.Instant.fromEpochMilliseconds(0).toString(),
      };
    });
  });

  const listCustomers = Effect.fn("AdministrationService.listCustomers")(
    function* (input: AdministrationCustomerListInput) {
      const { dateFilterUnavailable, where } =
        yield* getCustomerListFilter(input);
      const countRows = yield* db
        .select({
          value: countDistinct(listEntries.customerId),
        })
        .from(listEntries)
        .where(where);
      const total = Number(countRows[0]?.value ?? 0);
      const pagination = getAdministrationPagination({
        pageSize: customerPageSize,
        requestedPage: input.page,
        total,
      });
      const rows = yield* selectCustomerSummaryRows(input, where)
        .limit(customerPageSize)
        .offset(pagination.offset);
      return {
        dateFilterUnavailable,
        items: yield* toCustomerSummaries(rows),
        page: pagination.page,
        pageCount: pagination.pageCount,
        total,
      };
    }
  );

  const exportCustomers = Effect.fn("AdministrationService.exportCustomers")(
    function* (input: AdministrationCustomerExportInput) {
      // A failed range read fails the export, so the filter is never left
      // unavailable here.
      const { where } = yield* getCustomerListFilter(input, failProviderRead);
      const rows = yield* selectCustomerSummaryRows(input, where);
      yield* Effect.annotateCurrentSpan({ customerCount: rows.length });
      return yield* toCustomerSummaries(rows, failProviderRead);
    }
  );

  const loadCustomerReservations = Effect.fn(
    "AdministrationService.loadCustomerReservations"
  )(function* (input: CustomerReservationsInput) {
    const where = and(
      eq(workspaceReservations.dotyposCustomerId, input.customerId),
      excludeReservationFamily(input.excludedType)
    );
    const countRows = yield* db
      .select({ value: count() })
      .from(workspaceReservations)
      .where(where);
    const total = Number(countRows[0]?.value ?? 0);
    const pagination = getAdministrationPagination({
      pageSize: customerReservationPageSize,
      requestedPage: input.page,
      total,
    });
    const rows = yield* db
      .select(safeReservationSelection)
      .from(workspaceReservations)
      .where(where)
      .orderBy(desc(workspaceReservations.updatedAt))
      .limit(customerReservationPageSize)
      .offset(pagination.offset)
      .pipe(Effect.flatMap(StoredReservationDetails.decodeRows));
    return {
      items: yield* enrichRows(rows),
      page: pagination.page,
      pageCount: pagination.pageCount,
      total,
    };
  });

  const loadCustomerActivity = Effect.fn(
    "AdministrationService.loadCustomerActivity"
  )(function* <E = never>(
    customerId: DotyposCustomerId,
    options?: ReservationFamilyExclusion,
    policy: ProviderReadPolicy<E> = degradeProviderRead
  ) {
    const { attemptRowsWithSentinel, marketingConsentRows, recentRows } =
      yield* Effect.all(
        {
          recentRows: db
            .select(safeReservationSelection)
            .from(workspaceReservations)
            .where(
              and(
                eq(workspaceReservations.dotyposCustomerId, customerId),
                excludeReservationFamily(options?.excludedType)
              )
            )
            .orderBy(desc(workspaceReservations.updatedAt))
            .limit(customerActivityReservationLimit + 1)
            .pipe(Effect.flatMap(StoredReservationDetails.decodeRows)),
          attemptRowsWithSentinel: db
            .select({
              attempt: safePaymentAttemptSelection,
              reservation: {
                id: workspaceReservations.id,
                reservationDetails: workspaceReservations.reservationDetails,
              },
            })
            .from(paymentAttempts)
            .innerJoin(
              workspaceReservations,
              eq(
                paymentAttempts.workspaceReservationId,
                workspaceReservations.id
              )
            )
            .where(eq(workspaceReservations.dotyposCustomerId, customerId))
            .orderBy(desc(paymentAttempts.createdAt))
            .limit(customerActivityTransactionLimit + 1)
            .pipe(
              Effect.flatMap((rows) =>
                Effect.forEach(rows, ({ attempt, reservation }) =>
                  StoredReservationDetails.decodeRow(reservation).pipe(
                    Effect.map((decoded) => ({
                      attempt,
                      reservation: decoded,
                    }))
                  )
                )
              )
            ),
          marketingConsentRows: db
            .select({
              documentHash: customerMarketingConsents.documentHash,
              grantedAt: customerMarketingConsents.grantedAt,
              locale: customerMarketingConsents.locale,
              withdrawnAt: customerMarketingConsents.withdrawnAt,
            })
            .from(customerMarketingConsents)
            .where(eq(customerMarketingConsents.dotyposCustomerId, customerId))
            .limit(1),
        },
        { concurrency: 3 }
      );
    const marketingConsent = toCustomerMarketingConsent(
      marketingConsentRows[0]
    );

    // A family filter can hide every reservation while payments and totals
    // still belong in the customer's activity.
    if (recentRows.length === 0 && options?.excludedType === undefined) {
      return {
        reservations: [],
        reservationHistoryTruncated: false,
        transactions: [],
        transactionHistoryTruncated: false,
        stats: {
          reservationCount: 0,
          favoriteProduct: null,
          favoriteReservationProduct: null,
          revenue: [],
          discountSavings: [],
        },
        marketingConsent,
      } satisfies AdministrationCustomerActivity;
    }

    const rows = recentRows.slice(0, customerActivityReservationLimit);
    const productKind = StoredReservationDetails.kind;
    const productTier = sql<
      string | null
    >`${StoredReservationDetails.property("cowork", "tier")}`;
    const productCount = count();
    const {
      applicationRows,
      productRows,
      reservationCountRows,
      reservations,
      revenueRows,
    } = yield* Effect.all(
      {
        reservations: enrichRows(rows, undefined, policy),
        reservationCountRows: db
          .select({ value: count() })
          .from(workspaceReservations)
          .where(
            and(
              eq(workspaceReservations.dotyposCustomerId, customerId),
              successfulReservationCondition
            )
          ),
        revenueRows: db
          .select({
            // Revenue is what Deskohub keeps: a recorded Nexi refund,
            // full or partial, comes off the paid amount.
            value: sum(
              sql`${paymentAttempts.amountValue} - coalesce(${paymentAttempts.refundedAmountValue}, 0)`
            ),
            exponent: paymentAttempts.amountExponent,
            currency: paymentAttempts.currency,
          })
          .from(paymentAttempts)
          .innerJoin(
            workspaceReservations,
            eq(paymentAttempts.workspaceReservationId, workspaceReservations.id)
          )
          .where(
            and(
              eq(workspaceReservations.dotyposCustomerId, customerId),
              eq(paymentAttempts.state, "paid")
            )
          )
          .groupBy(paymentAttempts.amountExponent, paymentAttempts.currency),
        applicationRows: db
          .select({
            value: sum(discountApplications.appliedAmountValue),
            exponent: discountApplications.appliedAmountExponent,
            currency: discountApplications.appliedAmountCurrency,
          })
          .from(discountApplications)
          .innerJoin(
            paymentAttempts,
            eq(discountApplications.paymentAttemptId, paymentAttempts.id)
          )
          .innerJoin(
            workspaceReservations,
            eq(
              discountApplications.workspaceReservationId,
              workspaceReservations.id
            )
          )
          .where(
            and(
              eq(workspaceReservations.dotyposCustomerId, customerId),
              eq(paymentAttempts.state, "paid")
            )
          )
          .groupBy(
            discountApplications.appliedAmountExponent,
            discountApplications.appliedAmountCurrency
          ),
        productRows: db
          .select({
            count: productCount,
            kind: productKind,
            tier: productTier,
          })
          .from(workspaceReservations)
          .where(
            and(
              eq(workspaceReservations.dotyposCustomerId, customerId),
              notInArray(workspaceReservations.reservationState, [
                "cancelled",
                "hold_expired",
              ])
            )
          )
          .groupBy(productKind, productTier)
          .orderBy(desc(productCount), productKind, productTier)
          .limit(1),
      },
      { concurrency: 7 }
    );
    const attemptRows = attemptRowsWithSentinel.slice(
      0,
      customerActivityTransactionLimit
    );
    const favoriteProduct = getFavoriteReservationProduct(productRows[0]);

    return {
      reservations,
      reservationHistoryTruncated:
        recentRows.length > customerActivityReservationLimit,
      transactions: attemptRows.map(({ attempt, reservation }) => ({
        attempt: toAdministrationPaymentAttempt(attempt),
        reservation: {
          id: reservation.id,
          typeLabel: getReservationTypeLabel(reservation),
          product: getAdministrationReservationProduct(
            reservation.reservationDetails
          ),
        },
      })),
      transactionHistoryTruncated:
        attemptRowsWithSentinel.length > customerActivityTransactionLimit,
      stats: {
        reservationCount: Number(reservationCountRows[0]?.value ?? 0),
        favoriteProduct:
          favoriteProduct && getReservationProductLabel(favoriteProduct),
        favoriteReservationProduct: favoriteProduct,
        revenue: toMoneyTotals(revenueRows),
        discountSavings: toMoneyTotals(applicationRows),
      },
      marketingConsent,
    } satisfies AdministrationCustomerActivity;
  });

  const loadCustomerReservationActivity = Effect.fn(
    "AdministrationService.loadCustomerReservationActivity"
  )(function* (customerId: DotyposCustomerId) {
    const { from, to } = getReservationActivityRange();
    const range = { from: from.toString(), to: to.toString() };
    const reservations = yield* dotypos
      .listReservations({
        customerId,
        ...getAdministrationReservationHeldRangeBounds(range),
        order: "startDateAscending",
      })
      .pipe(
        Effect.catch(
          passControlFlowThrough((cause) => {
            return Effect.logWarning(
              "Customer reservation activity unavailable",
              { cause, customerId }
            ).pipe(Effect.as(null));
          })
        )
      );

    if (!reservations) {
      return {
        from: from.toString(),
        to: to.toString(),
        dates: null,
      } satisfies AdministrationCustomerReservationActivity;
    }

    const reservationIds = reservations.map((reservation) => reservation.id);
    const linkedRows =
      reservationIds.length === 0
        ? []
        : yield* db
            .select({
              id: workspaceReservations.id,
              dotyposReservationId: workspaceReservations.dotyposReservationId,
              reservationDetails: workspaceReservations.reservationDetails,
              fulfillmentState: workspaceReservations.fulfillmentState,
              fulfilledAt: workspaceReservations.fulfilledAt,
              paymentState: workspaceReservations.paymentState,
              reservationState: workspaceReservations.reservationState,
            })
            .from(workspaceReservations)
            .where(
              and(
                eq(workspaceReservations.dotyposCustomerId, customerId),
                inArray(
                  workspaceReservations.dotyposReservationId,
                  reservationIds
                )
              )
            )
            .pipe(Effect.flatMap(StoredReservationDetails.decodeRows));
    const linkedReservations = new Map(
      linkedRows.flatMap(({ dotyposReservationId, ...row }) =>
        dotyposReservationId ? ([[dotyposReservationId, row]] as const) : []
      )
    );

    return {
      from: from.toString(),
      to: to.toString(),
      dates: summarizeCustomerReservationActivity({
        linkedReservations,
        range,
        reservations,
      }),
    } satisfies AdministrationCustomerReservationActivity;
  });

  return {
    listCustomers,
    exportCustomers,
    loadCustomerReservations,
    loadCustomerActivity,
    loadCustomerActivityStrict: Effect.fn(
      "AdministrationService.loadCustomerActivityStrict"
    )((customerId: DotyposCustomerId) =>
      loadCustomerActivity(customerId, undefined, failProviderRead)
    ),
    loadCustomerReservationActivity,
  };
});

type CustomerActivityReservation = Pick<
  SafeReservationRow,
  | "id"
  | "reservationDetails"
  | "fulfillmentState"
  | "fulfilledAt"
  | "paymentState"
  | "reservationState"
>;

type CustomerReservationActivity = {
  readonly category: AdministrationCustomerReservationActivityCategory;
  readonly count: number;
};

const getCustomerReservationActivityCategory = (
  reservationDetails: SafeReservationRow["reservationDetails"]
): AdministrationCustomerReservationActivityCategory =>
  reservationDetails.kind === "cowork"
    ? (`cowork-${reservationDetails.entryTier}` as const)
    : reservationDetails.kind;

/**
 * The date and category of a confirmed booking whose Workspace reservation
 * completed, if its date falls in the range.
 */
const getCompletedCustomerBooking = ({
  linkedReservations,
  range,
  reservation,
}: {
  readonly linkedReservations: ReadonlyMap<
    DotyposReservationId,
    CustomerActivityReservation
  >;
  readonly range: AdministrationReservationDateRange;
  readonly reservation: DotyposReservation;
}) => {
  if (reservation.status !== "CONFIRMED") return undefined;
  const row = linkedReservations.get(reservation.id);
  if (!row || !isCompletedReservation(row)) {
    return undefined;
  }
  const date = getReservationDate(reservation, row.reservationDetails);
  return isAdministrationDateInRange(date, range)
    ? {
        date,
        category: getCustomerReservationActivityCategory(
          row.reservationDetails
        ),
      }
    : undefined;
};

/** A date's activity with one more booking; the higher-priority category names it. */
const addCustomerReservationActivity = (
  current: CustomerReservationActivity | undefined,
  category: AdministrationCustomerReservationActivityCategory
): CustomerReservationActivity => ({
  count: (current?.count ?? 0) + 1,
  category:
    !current ||
    customerReservationActivityCategoryPriority[category] >
      customerReservationActivityCategoryPriority[current.category]
      ? category
      : current.category,
});

/** The completed bookings per date, in date order. */
const summarizeCustomerReservationActivity = ({
  linkedReservations,
  range,
  reservations,
}: {
  readonly linkedReservations: ReadonlyMap<
    DotyposReservationId,
    CustomerActivityReservation
  >;
  readonly range: AdministrationReservationDateRange;
  readonly reservations: readonly DotyposReservation[];
}) => {
  const activityByDate = new Map<string, CustomerReservationActivity>();
  for (const reservation of reservations) {
    const booking = getCompletedCustomerBooking({
      linkedReservations,
      range,
      reservation,
    });
    if (!booking) continue;
    activityByDate.set(
      booking.date,
      addCustomerReservationActivity(
        activityByDate.get(booking.date),
        booking.category
      )
    );
  }
  return [...activityByDate]
    .map(([date, activity]) => ({ date, ...activity }))
    .toSorted((left, right) => left.date.localeCompare(right.date));
};
