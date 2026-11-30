import {
  type DotyposCustomer,
  type DotyposCustomerId,
  type DotyposReadFailure,
  type DotyposReservation,
  type DotyposReservationId,
  DotyposService,
} from "@deskohub/dotypos";
import { passControlFlowThrough } from "@deskohub/workspace-domain/shared/backend/control-flow-passthrough";
import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  inArray,
  isNotNull,
  max,
  notInArray,
  type SQL,
  sql,
  sum,
} from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { equalsAny } from "@/db/equals-any";
import {
  customerMarketingConsents,
  discountApplications,
  paymentAttempts,
  type WorkspaceReservationRow,
  workspaceReservations,
} from "@/db/schema";
import { ReservationAuthorDirectory } from "@/features/account";
import { ReservationInvoiceService } from "@/features/accounting/backend/reservation-invoice.service";
import {
  type WorkspaceCoworkProductTier,
  workspaceCoworkTiers,
} from "@/features/checkout/product-catalog";
import { marketingConsentState } from "@/features/legal/backend/marketing-consent-ledger";
import type { MarketingConsentStatus } from "@/features/legal/marketing-consent-status";
import { loadEarlySetupDetails } from "@/features/reservation/backend/early-setup-details";
import {
  StoredReservationDetails,
  type WorkspaceReservationDetailsMalformedError,
} from "@/features/reservation/backend/stored-reservation-details.server";
import { WorkspaceReservationRepository } from "@/features/reservation/backend/workspace-reservation.repository";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import type { WorkspaceReservationKind } from "@/features/reservation/reservation-kind";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import type { Money } from "@/shared/money/money";
import { workspaceSiteConstants } from "@/shared/utils";
import { instantStringSchema } from "@/shared/utils/temporal";
import {
  type AdministrationBookingSummary,
  type AdministrationCustomerSummary,
  type AdministrationPaymentAttempt,
  type AdministrationReservationActivity,
  type AdministrationReservationActivityDate,
  type AdministrationReservationSummary,
  type AdministrationSortDirection,
  excludeReservationFamily,
  findBookingTable,
  getReservationActivityRange,
  getReservationTypeLabel,
  makeAdministrationReadCore,
  type ReservationFamilyExclusion,
  type SafeReservationRow,
  safePaymentAttemptSelection,
  safeReservationSelection,
  toAdministrationPaymentAttempt,
  toBookingSummary,
  toIsoString,
} from "./administration-read-core";
import {
  type AdministrationReservationDetail,
  type AdministrationReservationExportInput,
  type AdministrationReservationPage,
  makeAdministrationReservationReads,
  type ReservationListInput,
} from "./administration-reservation-reads";
import { AdministrationCustomerDirectory } from "./customer-directory.service";
import { describeAdministrationCustomer } from "./customer-identity";
import { getAdministrationPagination } from "./listing";
import {
  type IPaymentAdministrationService,
  PaymentAdministrationService,
} from "./payment-administration.service";
import { PostHogReservationHistory } from "./posthog-reservation-history";
import {
  type AdministrationListSourceUnavailableError,
  degradeProviderRead,
  failProviderRead,
  type ProviderReadPolicy,
} from "./provider-read-policy";
import {
  type EarlySetupDetailsById,
  getAdministrationReservationHeldRangeBounds,
  getBookedStart,
  getBookedStartsAt,
  getEarlySetupDetails,
  getReservationDate,
  isAdministrationDateInRange,
} from "./reservation-booked-date";
import {
  type AdministrationReservationDateRange,
  getAdministrationOverviewDateRanges,
  getAdministrationReservationDateRange,
} from "./reservation-date-range";
import {
  type AdministrationReservationProduct,
  getAdministrationReservationProduct,
} from "./reservation-product";
import { getAdministrationReservationStatus } from "./reservation-status";
import { successfulReservationCondition } from "./reservation-status-condition";

export type {
  AdministrationBookingSummary,
  AdministrationCustomerSummary,
  AdministrationPaymentAttempt,
  AdministrationReservationActivity,
  AdministrationReservationActivityDate,
  AdministrationReservationSummary,
} from "./administration-read-core";
export type {
  AdministrationReservationAccessGrant,
  AdministrationReservationDetail,
  AdministrationReservationExportInput,
  AdministrationReservationListInput,
  AdministrationReservationPage,
  AdministrationTimelineItem,
} from "./administration-reservation-reads";

const bookingPageSize = 24;
const customerPageSize = 24;
const customerReservationPageSize = 10;
const customerActivityReservationLimit = 24;
const customerActivityTransactionLimit = 50;

type CustomerReservationsInput = ReservationFamilyExclusion & {
  readonly customerId: DotyposCustomerId;
  readonly page?: number;
};

/**
 * The customer list's criteria. `from` and `to` are inclusive Workspace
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

export type AdministrationBookingListInput = {
  readonly date: string;
  readonly direction?: AdministrationSortDirection;
  readonly page?: number;
  readonly sort?: AdministrationBookingSort;
};

type AdministrationBookingSort = "booking" | "status";

export type AdministrationBookingPage = {
  readonly items: readonly AdministrationBookingSummary[];
  readonly page: number;
  readonly pageCount: number;
  readonly total: number;
};

export type AdministrationBookingDetail = {
  readonly booking: AdministrationBookingSummary;
  readonly references: {
    readonly bookingId: DotyposReservationId;
    readonly customerId: DotyposCustomerId | null;
    readonly workspaceReservationId: WorkspaceReservationId | null;
  };
};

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

export type AdministrationOverviewMetric = {
  readonly completed: number;
  readonly unavailable: boolean;
  readonly value: number;
};

type AdministrationCustomerOverviewMetric = {
  readonly customers: readonly Pick<
    AdministrationCustomerSummary,
    "customer" | "customerId"
  >[];
  readonly unavailable: boolean;
  readonly value: number;
};

type AdministrationReservationOverview = {
  readonly ranges: ReturnType<typeof getAdministrationOverviewDateRanges>;
  readonly today: AdministrationOverviewMetric;
  readonly upcoming: AdministrationOverviewMetric;
  readonly lastSevenDays: AdministrationOverviewMetric;
};

export type AdministrationOverview = AdministrationReservationOverview & {
  readonly uniqueCustomers: AdministrationCustomerOverviewMetric;
  readonly newCustomers: AdministrationCustomerOverviewMetric;
};

type AdministrationOverviewRow = Pick<
  WorkspaceReservationRow,
  "failureCode" | "fulfillmentState" | "paymentState" | "reservationState"
> & {
  readonly id: DotyposReservationId | null;
  readonly customerId: DotyposCustomerId;
};

/**
 * Linked Dotypos bookings booked in a range, with the stored details of the
 * early-setup meeting rooms among them.
 */
type AdministrationLinkedBookings = {
  readonly items: readonly DotyposReservation[];
  readonly earlySetupDetails: EarlySetupDetailsById;
};

export type AdministrationOverviewSource = {
  readonly currentDate: Temporal.PlainDate;
  readonly ranges: ReturnType<typeof getAdministrationOverviewDateRanges>;
  readonly reservations:
    | ({ readonly kind: "available" } & AdministrationLinkedBookings)
    | { readonly kind: "unavailable" };
  readonly rows: readonly AdministrationOverviewRow[];
};

const decodeInstantString = Schema.decodeUnknownOption(instantStringSchema);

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

/** The English label of a customer's most booked product, as the API shows it. */
const getFavoriteProductLabel = (
  row:
    | { readonly kind: string | null; readonly tier: string | null }
    | undefined
): string | null => {
  if (row?.kind === "meeting-room") return "Meeting Room";
  if (row?.kind === "table") return "Team Table";
  return row?.tier
    ? `Cowork ${row.tier[0]?.toUpperCase()}${row.tier.slice(1)}`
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

const isReservationInRange = (
  reservation: DotyposReservation,
  range: AdministrationReservationDateRange,
  earlySetupDetails: EarlySetupDetailsById
) =>
  isAdministrationDateInRange(
    getReservationDate(
      reservation,
      getEarlySetupDetails(reservation, earlySetupDetails)
    ),
    range
  );

const countLinkedReservations = (input: {
  readonly linkedReservationIds: ReadonlySet<DotyposReservationId>;
  readonly range: AdministrationReservationDateRange;
  readonly reservations: readonly DotyposReservation[];
  readonly earlySetupDetails: EarlySetupDetailsById;
  readonly status?: DotyposReservation["status"];
}) =>
  new Set(
    input.reservations.flatMap((reservation) => {
      const id = reservation.id;
      return input.linkedReservationIds.has(id) &&
        isReservationInRange(
          reservation,
          input.range,
          input.earlySetupDetails
        ) &&
        (!input.status || reservation.status === input.status)
        ? [id]
        : [];
    })
  ).size;

const getDateRangeBounds = (startDate: string, endDate: string) => {
  const start = Temporal.PlainDate.from(startDate).toZonedDateTime({
    plainTime: Temporal.PlainTime.from("00:00"),
    timeZone: workspaceSiteConstants.location.timeZone,
  });
  const end = Temporal.PlainDate.from(endDate).toZonedDateTime({
    plainTime: Temporal.PlainTime.from("00:00"),
    timeZone: workspaceSiteConstants.location.timeZone,
  });
  return {
    startsAtOrAfter: start.toInstant().toString(),
    startsBefore: end.toInstant().toString(),
  };
};

const successfulReservationCount =
  sql<number>`count(*) filter (where ${successfulReservationCondition})`.mapWith(
    Number
  );

/**
 * The reservation's customer's current marketing consent state. The customer
 * list filters and displays this one definition, so both always agree.
 */
const customerMarketingConsentState = marketingConsentState(
  workspaceReservations.dotyposCustomerId
);

/**
 * Selects every reservation of a customer who has a successful reservation
 * among the given Dotypos bookings, so the customer's aggregates keep their
 * full history.
 */
const customerWithSuccessfulReservationAmong = (
  reservationIds: readonly DotyposReservationId[]
): SQL =>
  reservationIds.length === 0
    ? sql`false`
    : sql`${workspaceReservations.dotyposCustomerId} in (
        select ${workspaceReservations.dotyposCustomerId}
        from ${workspaceReservations}
        where ${and(
          equalsAny(workspaceReservations.dotyposReservationId, reservationIds),
          successfulReservationCondition
        )}
      )`;

export class AdministrationService extends Context.Service<
  AdministrationService,
  {
    readonly loadOverviewSource: () => Effect.Effect<
      AdministrationOverviewSource,
      EffectDrizzleQueryError
    >;
    readonly loadOverview: (
      source: AdministrationOverviewSource
    ) => Effect.Effect<AdministrationOverview, EffectDrizzleQueryError>;
    /**
     * Reservations with a paid Nexi attempt awaiting refund work, or a
     * customer's withdrawal owing a refund that its cancellation hasn't
     * marked yet.
     */
    readonly countReservationsNeedingRefund: () => Effect.Effect<
      number,
      EffectDrizzleQueryError
    >;
    readonly listReservations: (input: ReservationListInput) => Effect.Effect<
      AdministrationReservationPage & {
        readonly dateFilterUnavailable: boolean;
        readonly dateSortUnavailable: boolean;
      },
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    /**
     * Every reservation the list filters match, in list order, for a file
     * export. Where the list would show Dotypos details as unavailable, the
     * export fails with `AdministrationListSourceUnavailableError`.
     */
    readonly exportReservations: (
      input: AdministrationReservationExportInput
    ) => Effect.Effect<
      readonly AdministrationReservationSummary[],
      | EffectDrizzleQueryError
      | WorkspaceReservationDetailsMalformedError
      | AdministrationListSourceUnavailableError
    >;
    readonly loadReservation: (
      id: WorkspaceReservationId,
      relatedReservations?: ReservationFamilyExclusion
    ) => Effect.Effect<
      AdministrationReservationDetail | null,
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    readonly loadReservationProduct: (
      id: WorkspaceReservationId
    ) => Effect.Effect<
      AdministrationReservationProduct | null,
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    readonly findReservationId: (
      identifier: string
    ) => Effect.Effect<WorkspaceReservationId | null, EffectDrizzleQueryError>;
    readonly listBookings: (
      input: AdministrationBookingListInput
    ) => Effect.Effect<
      AdministrationBookingPage,
      | EffectDrizzleQueryError
      | WorkspaceReservationDetailsMalformedError
      | DotyposReadFailure
    >;
    readonly loadBooking: (
      id: DotyposReservationId
    ) => Effect.Effect<
      AdministrationBookingDetail | null,
      | EffectDrizzleQueryError
      | WorkspaceReservationDetailsMalformedError
      | DotyposReadFailure
    >;
    readonly loadBookingBreadcrumb: (
      id: DotyposReservationId
    ) => Effect.Effect<
      { readonly startsAt: string; readonly tableName: string | null } | null,
      EffectDrizzleQueryError | DotyposReadFailure
    >;
    readonly listCustomers: (
      input: AdministrationCustomerListInput
    ) => Effect.Effect<
      {
        readonly dateFilterUnavailable: boolean;
        readonly items: readonly AdministrationCustomerSummary[];
        readonly page: number;
        readonly pageCount: number;
        readonly total: number;
      },
      EffectDrizzleQueryError
    >;
    /**
     * Every customer the list filters match, in list order, for a file export.
     * Where the list would show Dotypos details as unavailable, the export
     * fails with `AdministrationListSourceUnavailableError`.
     */
    readonly exportCustomers: (
      input: AdministrationCustomerExportInput
    ) => Effect.Effect<
      readonly AdministrationCustomerSummary[],
      EffectDrizzleQueryError | AdministrationListSourceUnavailableError
    >;
    readonly loadCustomerReservations: (
      input: CustomerReservationsInput
    ) => Effect.Effect<
      AdministrationReservationPage,
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    readonly loadCustomerActivity: (
      customerId: DotyposCustomerId,
      options?: ReservationFamilyExclusion
    ) => Effect.Effect<
      AdministrationCustomerActivity,
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    /** Same bounded history as the dashboard, failing instead of degrading provider reads. */
    readonly loadCustomerActivityStrict: (
      customerId: DotyposCustomerId
    ) => Effect.Effect<
      AdministrationCustomerActivity,
      | EffectDrizzleQueryError
      | WorkspaceReservationDetailsMalformedError
      | AdministrationListSourceUnavailableError
    >;
    readonly loadCustomerReservationActivity: (
      customerId: DotyposCustomerId
    ) => Effect.Effect<
      AdministrationCustomerReservationActivity,
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    readonly loadReservationActivity: () => Effect.Effect<
      AdministrationReservationActivity,
      EffectDrizzleQueryError
    >;
    readonly listOrders: IPaymentAdministrationService["listOrders"];
    readonly loadOrder: IPaymentAdministrationService["loadOrder"];
    readonly listOperations: IPaymentAdministrationService["listOperations"];
    readonly loadOperation: IPaymentAdministrationService["loadOperation"];
  }
>()("@deskohub-workspace/administration/AdministrationService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const dotypos = yield* DotyposService;
      const paymentAdministration = yield* PaymentAdministrationService;
      const customerDirectory = yield* AdministrationCustomerDirectory;
      const readCore = yield* makeAdministrationReadCore;
      const { enrichRows, loadBookingTables, loadReservationRangeMap } =
        readCore;
      const {
        countReservationsNeedingRefund,
        listReservations,
        exportReservations,
        loadReservation,
        loadReservationProduct,
        findReservationId,
      } = yield* makeAdministrationReservationReads(readCore);

      const listBookings = Effect.fn("AdministrationService.listBookings")(
        function* (input: AdministrationBookingListInput) {
          // Dotypos holds an early-setup meeting room from before its booked
          // start, so the read starts that much earlier and the bookings'
          // stored details decide their booked start, date, and order.
          const range = { from: input.date, to: input.date };
          const heldBookings = yield* dotypos.listReservations({
            ...getAdministrationReservationHeldRangeBounds(range),
            order: "startDateAscending",
          });
          const earlySetupDetails = yield* loadEarlySetupDetails(
            db,
            heldBookings.map(({ id }) => id)
          );
          const direction = input.direction === "desc" ? -1 : 1;
          const sortedBookings = heldBookings
            .flatMap((booking) => {
              const details = earlySetupDetails.get(booking.id);
              return isAdministrationDateInRange(
                getReservationDate(booking, details),
                range
              )
                ? [{ booking, startsAt: getBookedStart(booking, details) }]
                : [];
            })
            .toSorted((left, right) => {
              const byStart = Temporal.Instant.compare(
                left.startsAt,
                right.startsAt
              );
              const primary =
                input.sort === "status"
                  ? left.booking.status.localeCompare(right.booking.status)
                  : byStart;
              return (
                direction *
                (primary ||
                  byStart ||
                  left.booking.id.localeCompare(right.booking.id))
              );
            })
            .map(({ booking }) => booking);
          const pagination = getAdministrationPagination({
            pageSize: bookingPageSize,
            requestedPage: input.page,
            total: sortedBookings.length,
          });
          const pageBookings = sortedBookings.slice(
            pagination.offset,
            pagination.offset + bookingPageSize
          );
          const bookingIds = pageBookings.map(({ id }) => id);
          const customerIds = [
            ...new Set(
              pageBookings.flatMap((booking) =>
                booking._customerId ? [booking._customerId] : []
              )
            ),
          ];
          const { customersById, rows, tables } = yield* Effect.all(
            {
              customersById: customerDirectory.findMany(customerIds),
              rows:
                bookingIds.length > 0
                  ? db
                      .select(safeReservationSelection)
                      .from(workspaceReservations)
                      .where(
                        inArray(
                          workspaceReservations.dotyposReservationId,
                          bookingIds
                        )
                      )
                      .pipe(Effect.flatMap(StoredReservationDetails.decodeRows))
                  : Effect.succeed<readonly SafeReservationRow[]>([]),
              tables: loadBookingTables(),
            },
            { concurrency: 3 }
          );
          const rowsByBookingId = new Map(
            rows.flatMap((row) =>
              row.dotyposReservationId
                ? [[row.dotyposReservationId, row] as const]
                : []
            )
          );
          const tablesById = new Map(
            tables.map((table) => [table.id, table] as const)
          );

          const now = yield* DateTime.nowAsDate;
          return {
            items: pageBookings.map((booking) =>
              toBookingSummary({
                booking,
                now,
                customer: booking._customerId
                  ? (customersById.get(booking._customerId) ?? null)
                  : null,
                row: rowsByBookingId.get(booking.id) ?? null,
                table: booking._tableId
                  ? (tablesById.get(booking._tableId) ?? null)
                  : null,
              })
            ),
            page: pagination.page,
            pageCount: pagination.pageCount,
            total: sortedBookings.length,
          } satisfies AdministrationBookingPage;
        }
      );

      /** The Dotypos booking, or null when Dotypos no longer has it. */
      const findBookingDetails = (id: DotyposReservationId) =>
        dotypos.getReservation(id).pipe(
          Effect.map(Option.getOrNull),
          // A missing booking is the none above, so a not-found rejection
          // here is the booking's linked customer missing, which also reads
          // as no booking for now.
          Effect.catchIf(
            (failure) =>
              failure._tag === "DotyposRejected" &&
              failure.reason === "not-found",
            () => Effect.succeed(null)
          )
        );

      const loadBooking = Effect.fn("AdministrationService.loadBooking")(
        function* (id: DotyposReservationId) {
          const { details, rows, tables } = yield* Effect.all(
            {
              details: findBookingDetails(id),
              rows: db
                .select(safeReservationSelection)
                .from(workspaceReservations)
                .where(eq(workspaceReservations.dotyposReservationId, id))
                .limit(1)
                .pipe(Effect.flatMap(StoredReservationDetails.decodeRows)),
              tables: loadBookingTables(),
            },
            { concurrency: 3 }
          );
          if (!details) return null;
          const { customer, reservation } = details;
          const [row] = rows;
          const booking = toBookingSummary({
            booking: { ...reservation, id },
            customer,
            now: yield* DateTime.nowAsDate,
            row: row ?? null,
            table: findBookingTable(tables, reservation._tableId),
          });

          return {
            booking,
            references: {
              bookingId: id,
              customerId: booking.customerId,
              workspaceReservationId: booking.linkedReservation?.id ?? null,
            },
          } satisfies AdministrationBookingDetail;
        }
      );

      const loadBookingBreadcrumb = Effect.fn(
        "AdministrationService.loadBookingBreadcrumb"
      )(function* (id: DotyposReservationId) {
        const { details, earlySetupDetails, tables } = yield* Effect.all(
          {
            details: findBookingDetails(id),
            earlySetupDetails: loadEarlySetupDetails(db, [id]),
            tables: loadBookingTables(),
          },
          { concurrency: 3 }
        );
        if (!details) return null;
        return {
          startsAt: getBookedStartsAt(
            details.reservation,
            earlySetupDetails.get(id)
          ),
          tableName:
            findBookingTable(tables, details.reservation._tableId)?.name ??
            null,
        };
      });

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
        const dateReservations = yield* loadReservationRangeMap(
          dateRange,
          policy
        );
        const conditions: SQL[] = [];
        if (dateRange) {
          // A booking Dotypos cancelled doesn't count, even when Deskohub
          // still records it as fulfilled.
          conditions.push(
            customerWithSuccessfulReservationAmong(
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
        const lastActivityAt = max(workspaceReservations.updatedAt);
        const order = input.direction === "asc" ? asc : desc;
        return db
          .select({
            customerId: workspaceReservations.dotyposCustomerId,
            marketingConsent: customerMarketingConsentState,
            reservationCount: successfulReservationCount,
            lastActivityAt,
          })
          .from(workspaceReservations)
          .where(where)
          .groupBy(workspaceReservations.dotyposCustomerId)
          .orderBy(
            order(
              input.sort === "reservations"
                ? successfulReservationCount
                : lastActivityAt
            ),
            asc(workspaceReservations.dotyposCustomerId)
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
              value: countDistinct(workspaceReservations.dotyposCustomerId),
            })
            .from(workspaceReservations)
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

      const exportCustomers = Effect.fn(
        "AdministrationService.exportCustomers"
      )(function* (input: AdministrationCustomerExportInput) {
        // A failed range read fails the export, so the filter is never left
        // unavailable here.
        const { where } = yield* getCustomerListFilter(input, failProviderRead);
        const rows = yield* selectCustomerSummaryRows(input, where);
        yield* Effect.annotateCurrentSpan({ customerCount: rows.length });
        return yield* toCustomerSummaries(rows, failProviderRead);
      });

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
                    reservationDetails:
                      workspaceReservations.reservationDetails,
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
                .where(
                  eq(customerMarketingConsents.dotyposCustomerId, customerId)
                )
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
                eq(
                  paymentAttempts.workspaceReservationId,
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
                paymentAttempts.amountExponent,
                paymentAttempts.currency
              ),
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
        const favoriteProduct = productRows[0];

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
            favoriteProduct: getFavoriteProductLabel(favoriteProduct),
            favoriteReservationProduct:
              getFavoriteReservationProduct(favoriteProduct),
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

        const reservationIds = reservations.map(
          (reservation) => reservation.id
        );
        const linkedRows =
          reservationIds.length === 0
            ? []
            : yield* db
                .select({
                  id: workspaceReservations.id,
                  dotyposReservationId:
                    workspaceReservations.dotyposReservationId,
                  reservationDetails: workspaceReservations.reservationDetails,
                  fulfillmentState: workspaceReservations.fulfillmentState,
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

      /**
       * Counts every live booking in the activity range that a Workspace
       * reservation links, whatever its Dotypos status or Workspace lifecycle,
       * as the Overview reservation total does.
       */
      const loadReservationActivity = Effect.fn(
        "AdministrationService.loadReservationActivity"
      )(function* () {
        const { from, to } = getReservationActivityRange();
        const range = { from: from.toString(), to: to.toString() };
        const linkedRows = yield* db
          .select({ id: workspaceReservations.dotyposReservationId })
          .from(workspaceReservations)
          .where(isNotNull(workspaceReservations.dotyposReservationId))
          .pipe(
            Effect.tap((rows) =>
              Effect.annotateCurrentSpan({ linkedRowCount: rows.length })
            ),
            Effect.withSpan(
              "AdministrationService.loadReservationActivity.databaseLinkage"
            )
          );
        const reservations = yield* listLinkedBookings(
          linkedRows.flatMap(({ id }) => (id ? [id] : [])),
          range
        ).pipe(
          Effect.catch(
            passControlFlowThrough((cause) => {
              return Effect.logWarning("Reservation activity unavailable", {
                cause,
                ...range,
              }).pipe(Effect.as(null));
            })
          ),
          Effect.tap((bookings) =>
            Effect.annotateCurrentSpan({
              reservationCount: bookings?.items.length ?? 0,
              unavailable: bookings === null,
            })
          ),
          Effect.withSpan(
            "AdministrationService.loadReservationActivity.reservationProvider"
          )
        );

        if (!reservations) {
          return {
            ...range,
            dates: null,
          } satisfies AdministrationReservationActivity;
        }

        const countByDate = new Map<string, number>();
        for (const reservation of reservations.items) {
          const date = getReservationDate(
            reservation,
            getEarlySetupDetails(reservation, reservations.earlySetupDetails)
          );
          countByDate.set(date, (countByDate.get(date) ?? 0) + 1);
        }

        return {
          ...range,
          dates: [...countByDate]
            .map(([date, count]) => ({ date, count }))
            .toSorted((left, right) => left.date.localeCompare(right.date)),
        } satisfies AdministrationReservationActivity;
      });

      const loadOverviewSource = Effect.fn(
        "AdministrationService.loadOverviewSource"
      )(function* () {
        const currentDate = getCurrentWorkspaceDate();
        const ranges = getAdministrationOverviewDateRanges(currentDate);
        const overviewRange = {
          from: ranges.lastSevenDays.from,
          to: ranges.upcoming.to,
        };
        const linkedRows: readonly AdministrationOverviewRow[] = yield* db
          .select({
            id: workspaceReservations.dotyposReservationId,
            customerId: workspaceReservations.dotyposCustomerId,
            failureCode: workspaceReservations.failureCode,
            fulfillmentState: workspaceReservations.fulfillmentState,
            paymentState: workspaceReservations.paymentState,
            reservationState: workspaceReservations.reservationState,
          })
          .from(workspaceReservations)
          .where(isNotNull(workspaceReservations.dotyposReservationId))
          .pipe(
            Effect.tap((rows) =>
              Effect.annotateCurrentSpan({ linkedRowCount: rows.length })
            ),
            Effect.withSpan(
              "AdministrationService.loadOverviewSource.databaseLinkage"
            )
          );
        const reservations = yield* listLinkedBookings(
          linkedRows.flatMap(({ id }) => (id ? [id] : [])),
          overviewRange
        ).pipe(
          Effect.map((bookings) => ({
            kind: "available" as const,
            ...bookings,
          })),
          Effect.catch(
            passControlFlowThrough((cause) => {
              return Effect.logWarning("Reservation overview unavailable", {
                cause,
                ...overviewRange,
              }).pipe(Effect.as({ kind: "unavailable" as const }));
            })
          ),
          Effect.tap((result) =>
            Effect.annotateCurrentSpan({
              reservationCount:
                result.kind === "available" ? result.items.length : 0,
              unavailable: result.kind === "unavailable",
            })
          ),
          Effect.withSpan(
            "AdministrationService.loadOverviewSource.reservationProvider"
          )
        );
        const listedIds = new Set(
          reservations.kind === "available"
            ? reservations.items.map(({ id }) => id)
            : []
        );
        const rows = linkedRows.filter(({ id }) => id && listedIds.has(id));
        return { currentDate, ranges, reservations, rows };
      });

      /**
       * Reads the linked bookings booked in the range, in id filter batches.
       * Listing every Dotypos booking in a range instead costs hundreds of
       * sequential pages on a busy cloud. Dotypos holds an early-setup
       * meeting room from before its booked start, so the read starts that
       * much earlier and the bookings' stored details decide what stays.
       * The Overview ranks customers by their latest booked start, so every
       * booking reads its details, in one query.
       */
      const listLinkedBookings = Effect.fn(
        "AdministrationService.listLinkedBookings"
      )(function* (
        ids: readonly DotyposReservationId[],
        range: AdministrationReservationDateRange
      ) {
        const bounds = getAdministrationReservationHeldRangeBounds(range);
        const held = [
          ...(yield* dotypos.getReservationsByIds(ids.toSorted(), {
            ...bounds,
            order: "startDateAscending",
            concurrency: 3,
          })).values(),
        ];
        const earlySetupDetails = yield* loadEarlySetupDetails(
          db,
          held.map((reservation) => reservation.id)
        );
        return {
          items: held.filter((reservation) =>
            isReservationInRange(reservation, range, earlySetupDetails)
          ),
          earlySetupDetails,
        } satisfies AdministrationLinkedBookings;
      });

      const loadOverview = Effect.fn("AdministrationService.loadOverview")(
        function* (source: AdministrationOverviewSource) {
          const { currentDate, ranges, reservations, rows } = source;
          const customerIdsByReservationId = new Map(
            rows.flatMap(({ customerId, id }) =>
              id ? ([[id, customerId]] as const) : []
            )
          );
          const customerActivityBounds = getDateRangeBounds(
            ranges.lastSevenDays.from,
            currentDate.add({ days: 1 }).toString()
          );
          const customerActivityStartsAt = Temporal.Instant.from(
            customerActivityBounds.startsAtOrAfter
          );
          const customerActivityEndsBefore = Temporal.Instant.from(
            customerActivityBounds.startsBefore
          );
          const qualifyingReservationIds = getCompletedReservationIds(rows);
          const uniqueCustomerIds =
            reservations.kind === "available"
              ? getUniqueCustomerIds({
                  customerIdsByReservationId,
                  qualifyingReservationIds,
                  range: ranges.lastSevenDays,
                  reservations: reservations.items,
                  earlySetupDetails: reservations.earlySetupDetails,
                })
              : [];
          const customersById =
            yield* customerDirectory.findMany(uniqueCustomerIds);
          const now = yield* DateTime.nowAsDate;
          const newCustomerIds =
            reservations.kind === "available"
              ? getNewCustomerIds({
                  candidateIds: uniqueCustomerIds,
                  customersById,
                  endsBefore: customerActivityEndsBefore,
                  startsAt: customerActivityStartsAt,
                })
              : { ids: [], unavailable: true, value: 0 };
          const toCustomerMetric = (
            metric: {
              readonly ids: readonly DotyposCustomerId[];
              readonly unavailable: boolean;
              readonly value: number;
            },
            customersById: ReadonlyMap<DotyposCustomerId, DotyposCustomer>
          ): AdministrationCustomerOverviewMetric => ({
            customers: metric.ids.slice(0, 3).map((customerId) => {
              const customer = customersById.get(customerId);
              return {
                customer: customer
                  ? describeAdministrationCustomer(customer, now)
                  : null,
                customerId,
              };
            }),
            unavailable: metric.unavailable,
            value: metric.value,
          });
          const uniqueCustomers = toCustomerMetric(
            {
              ids: uniqueCustomerIds,
              unavailable: reservations.kind === "unavailable",
              value:
                reservations.kind === "available"
                  ? uniqueCustomerIds.length
                  : 0,
            },
            customersById
          );
          const newCustomers = toCustomerMetric(newCustomerIds, customersById);
          return {
            ...getAdministrationReservationOverview(source),
            uniqueCustomers,
            newCustomers,
          };
        }
      );

      return {
        loadOverviewSource,
        loadOverview,
        countReservationsNeedingRefund,
        listReservations,
        exportReservations,
        loadReservation,
        loadReservationProduct,
        findReservationId,
        listBookings,
        loadBooking,
        loadBookingBreadcrumb,
        listCustomers,
        exportCustomers,
        loadCustomerReservations,
        loadCustomerActivity,
        loadCustomerActivityStrict: Effect.fn(
          "AdministrationService.loadCustomerActivityStrict"
        )((customerId) =>
          loadCustomerActivity(customerId, undefined, failProviderRead)
        ),
        loadCustomerReservationActivity,
        loadReservationActivity,
        listOrders: paymentAdministration.listOrders,
        loadOrder: paymentAdministration.loadOrder,
        listOperations: paymentAdministration.listOperations,
        loadOperation: paymentAdministration.loadOperation,
      };
    })
  ).pipe(
    // The directory has one implementation: tests substitute `DotyposService` beneath it.
    Layer.provide(AdministrationCustomerDirectory.Default)
  );

  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        WorkspaceDotyposLayer,
        WorkspaceReservationRepository.Live,
        PaymentAdministrationService.Live,
        PostHogReservationHistory.Live,
        ReservationAuthorDirectory.Live,
        ReservationInvoiceService.Live
      )
    )
  );
}

type CustomerActivityReservation = Pick<
  SafeReservationRow,
  | "id"
  | "reservationDetails"
  | "fulfillmentState"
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
  if (!row || getAdministrationReservationStatus(row).group !== "complete") {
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

const getCompletedReservationIds = (
  rows: readonly AdministrationOverviewRow[]
) =>
  new Set(
    rows.flatMap((row) =>
      row.id && getAdministrationReservationStatus(row).group === "complete"
        ? [row.id]
        : []
    )
  );

export function getAdministrationReservationOverview({
  ranges,
  reservations,
  rows,
}: AdministrationOverviewSource) {
  if (reservations.kind === "unavailable") {
    const unavailable = {
      completed: 0,
      unavailable: true,
      value: 0,
    } as const;
    return {
      ranges,
      today: unavailable,
      upcoming: unavailable,
      lastSevenDays: unavailable,
    } satisfies AdministrationReservationOverview;
  }

  const linkedReservationIds = new Set(
    rows.flatMap(({ id }) => (id ? [id] : []))
  );
  const completedReservationIds = getCompletedReservationIds(rows);
  const getMetric = (range: AdministrationReservationDateRange) => ({
    completed: countLinkedReservations({
      linkedReservationIds: completedReservationIds,
      range,
      reservations: reservations.items,
      earlySetupDetails: reservations.earlySetupDetails,
      status: "CONFIRMED",
    }),
    unavailable: false,
    value: countLinkedReservations({
      linkedReservationIds,
      range,
      reservations: reservations.items,
      earlySetupDetails: reservations.earlySetupDetails,
    }),
  });
  return {
    ranges,
    today: getMetric(ranges.today),
    upcoming: getMetric(ranges.upcoming),
    lastSevenDays: getMetric(ranges.lastSevenDays),
  } satisfies AdministrationReservationOverview;
}

type CustomerBookingCandidates = {
  readonly customerIdsByReservationId: ReadonlyMap<
    DotyposReservationId,
    DotyposCustomerId
  >;
  readonly qualifyingReservationIds: ReadonlySet<DotyposReservationId>;
  readonly range: AdministrationReservationDateRange;
  readonly earlySetupDetails: EarlySetupDetailsById;
};

/**
 * The customer and booked start of a confirmed, qualifying booking in the
 * range. A booking without a Workspace customer doesn't count; one Dotypos
 * names no customer for keeps the Workspace customer.
 */
const getQualifyingCustomerBooking = (
  reservation: DotyposReservation,
  input: CustomerBookingCandidates
) => {
  const reservationId = reservation.id;
  const fallbackCustomerId =
    input.customerIdsByReservationId.get(reservationId);
  if (
    !fallbackCustomerId ||
    reservation.status !== "CONFIRMED" ||
    !input.qualifyingReservationIds.has(reservationId) ||
    !isReservationInRange(reservation, input.range, input.earlySetupDetails)
  )
    return undefined;

  return {
    customerId: reservation._customerId ?? fallbackCustomerId,
    startsAt: getBookedStart(
      reservation,
      input.earlySetupDetails.get(reservationId)
    ),
  };
};

/** Customer ids, latest instant first and then by id. */
const orderCustomerIdsByLatest = (
  entries: Iterable<readonly [DotyposCustomerId, Temporal.Instant]>
) =>
  [...entries]
    .toSorted(
      ([leftId, left], [rightId, right]) =>
        Temporal.Instant.compare(right, left) || leftId.localeCompare(rightId)
    )
    .map(([customerId]) => customerId);

function getUniqueCustomerIds(
  input: CustomerBookingCandidates & {
    readonly reservations: readonly DotyposReservation[];
  }
) {
  const latestBookingByCustomerId = new Map<
    DotyposCustomerId,
    Temporal.Instant
  >();
  for (const reservation of input.reservations) {
    const booking = getQualifyingCustomerBooking(reservation, input);
    if (!booking) continue;
    const latestBooking = latestBookingByCustomerId.get(booking.customerId);
    if (
      !latestBooking ||
      Temporal.Instant.compare(booking.startsAt, latestBooking) > 0
    )
      latestBookingByCustomerId.set(booking.customerId, booking.startsAt);
  }
  return orderCustomerIdsByLatest(latestBookingByCustomerId);
}

function getNewCustomerIds(input: {
  readonly candidateIds: readonly DotyposCustomerId[];
  readonly customersById: ReadonlyMap<DotyposCustomerId, DotyposCustomer>;
  readonly endsBefore: Temporal.Instant;
  readonly startsAt: Temporal.Instant;
}) {
  const newCustomers: [DotyposCustomerId, Temporal.Instant][] = [];
  for (const customerId of input.candidateIds) {
    const created = input.customersById.get(customerId)?.created;
    const createdAt = Option.getOrUndefined(
      decodeInstantString(created).pipe(
        Option.map((value) => Temporal.Instant.from(value))
      )
    );
    if (!createdAt) return { ids: [], unavailable: true, value: 0 } as const;
    if (
      Temporal.Instant.compare(createdAt, input.startsAt) >= 0 &&
      Temporal.Instant.compare(createdAt, input.endsBefore) < 0
    ) {
      newCustomers.push([customerId, createdAt]);
    }
  }
  const ids = orderCustomerIdsByLatest(newCustomers);
  return { ids, unavailable: false, value: ids.length } as const;
}
