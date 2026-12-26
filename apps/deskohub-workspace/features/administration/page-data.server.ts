import "server-only";

import type { DotyposCustomerId } from "@deskohub/dotypos";
import { Effect, Layer, Match, Option, Schema } from "effect";
import { cache } from "react";
import type { CurrentAdministrator } from "@/features/administrators/backend/current-administrator";
import {
  AdministrationRecordNotFound,
  runAdministrationPage,
} from "@/features/administrators/server/administration-request.server";
import type { Locale } from "@/features/i18n";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import { isAdminPassViewsOpen } from "@/features/passes/admin/pass-admin-access.server";
import {
  getSearchParamsDecoder,
  type SearchParamsRecord,
} from "@/shared/utils/search-params";
import {
  type AdministrationReservationListInput,
  AdministrationService,
} from "./administration.service";
import { bookingListQuery } from "./booking-list-query";
import type { AdminDotyposCustomer } from "./customer-identity";
import { customerListQuery } from "./customer-list-query";
import { getAdministrationCustomerName } from "./customer-presentation";
import {
  findAdministrationCustomer,
  listAdministrationCustomerReservations,
  listAdministrationCustomers,
  readAdministrationCustomerActivity,
  readAdministrationCustomerReservationActivity,
} from "./customer-transport.server";
import { formatAdministrationDateTime } from "./formatters";
import { listPageParam } from "./list-query";
import { operationListQuery } from "./operation-list-query";
import { orderListQuery } from "./order-list-query";
import {
  listPaymentOperations,
  listPaymentOrders,
  loadPaymentOperation,
  loadPaymentOrder,
} from "./payment-administration-transport.server";
import { reservationListQuery } from "./reservation-list-query";
import { getAdministrationReservationProductTitle } from "./reservation-product";
import {
  countAdministrationReservationsNeedingStaff,
  listAdministrationBookings,
  listAdministrationReservations,
  loadAdministrationBookingBreadcrumb,
  loadAdministrationBookingDetail,
  loadAdministrationReservationDetail,
  loadAdministrationReservationProduct,
  readAdministrationOverview,
  readAdministrationReservationActivity,
  readAdministrationReservationOverview,
} from "./reservation-reads-transport.server";
import {
  decodeDotyposCustomerRouteId,
  decodeDotyposReservationRouteId,
  decodeNexiOperationRouteId,
  decodeNexiOrderRouteId,
  decodeWorkspaceReservationRouteId,
} from "./route-identifiers.server";

export type AdministrationSearchParams = Promise<SearchParamsRecord>;

const decodeCustomerReservationsPage = getSearchParamsDecoder(
  Schema.Struct({ reservationsPage: listPageParam })
);

/** Runs an administration page read where the transport places it. */
const runAdministration = <A, E>(
  operation: string,
  read: (
    locale: Locale
  ) => Effect.Effect<A, E | AdministrationRecordNotFound, CurrentAdministrator>
) =>
  getRequestLocale().then((locale) =>
    runAdministrationPage(operation, read(locale), Layer.empty)
  );

/** Runs a read whose local side needs the administration service provided. */
const runAdministrationService = <A, E>(
  operation: string,
  read: Effect.Effect<
    A,
    E | AdministrationRecordNotFound,
    AdministrationService | CurrentAdministrator
  >
) => runAdministrationPage(operation, read, AdministrationService.Live);

/** Fails as not found where a read answers null. */
const found = <A>(value: A | null) =>
  value === null
    ? Effect.fail(new AdministrationRecordNotFound())
    : Effect.succeed(value);

/** The Overview's local source, read once per request. */
const loadAdministrationOverviewSource = cache(() =>
  runAdministrationService(
    "administration.overview-source",
    Effect.flatMap(AdministrationService, (administration) =>
      administration.loadOverviewSource()
    )
  )
);

const overviewSource = Effect.promise(() => loadAdministrationOverviewSource());

export const loadAdministrationOverview = () =>
  runAdministration("administration.overview", (locale) =>
    readAdministrationOverview(locale, overviewSource)
  );

export const loadAdministrationReservationAttention = cache(() =>
  runAdministration(
    "administration.reservation-attention",
    countAdministrationReservationsNeedingStaff
  )
);

export const loadAdministrationReservationActivity = cache(() =>
  runAdministration(
    "administration.reservation-activity",
    readAdministrationReservationActivity
  )
);

export const loadAdministrationReservationOverview = () =>
  runAdministration("administration.reservation-overview", (locale) =>
    readAdministrationReservationOverview(locale, overviewSource)
  );

const getAdministrationReservationListInput = (
  searchParams: AdministrationSearchParams
) =>
  runAdministrationPage(
    "administration.reservations-input",
    Effect.promise(() => searchParams).pipe(
      Effect.map(reservationListQuery.parse)
    ),
    Layer.empty
  );

const loadAdministrationReservationList = async (
  input: Promise<AdministrationReservationListInput>
) => {
  const [resolvedInput, includePassDays] = await Promise.all([
    input,
    isAdminPassViewsOpen(),
  ]);
  return runAdministration("administration.reservations", (locale) =>
    listAdministrationReservations(locale, {
      ...resolvedInput,
      ...(includePassDays && { includePassDays: true }),
    })
  );
};

export const loadAdministrationReservationsPage = (
  searchParams: AdministrationSearchParams
) => {
  const input = getAdministrationReservationListInput(searchParams);
  return { input, result: loadAdministrationReservationList(input) };
};

export const loadAdministrationReservation = cache((id: string) =>
  runAdministration(
    "administration.reservation",
    Effect.fn(function* (locale) {
      const reservationId = yield* decodeWorkspaceReservationRouteId(id);
      return yield* found(
        yield* loadAdministrationReservationDetail(locale, reservationId)
      );
    })
  )
);

export const loadAdministrationReservationBreadcrumbLabel = cache(
  async (id: string, locale: Locale) => {
    const product = await runAdministration(
      "administration.reservation-breadcrumb",
      (requestLocale) =>
        Effect.flatMap(decodeWorkspaceReservationRouteId(id), (reservationId) =>
          loadAdministrationReservationProduct(requestLocale, reservationId)
        )
    );
    return product && getAdministrationReservationProductTitle(product, locale);
  }
);

const getAdministrationBookingListInput = async (
  searchParams: AdministrationSearchParams
) => bookingListQuery.parse(await searchParams);

const loadAdministrationBookingList = async (
  input: ReturnType<typeof getAdministrationBookingListInput>
) => {
  const resolvedInput = await input;
  return runAdministration("administration.bookings", (locale) =>
    listAdministrationBookings(locale, resolvedInput)
  );
};

export const loadAdministrationBookingsPage = (
  searchParams: AdministrationSearchParams
) => {
  const input = getAdministrationBookingListInput(searchParams);
  return { input, result: loadAdministrationBookingList(input) };
};

export const loadAdministrationBooking = cache((id: string) =>
  runAdministration(
    "administration.booking",
    Effect.fn(function* (locale) {
      const bookingId = yield* decodeDotyposReservationRouteId(id);
      return yield* found(
        yield* loadAdministrationBookingDetail(locale, bookingId)
      );
    })
  )
);

export const loadAdministrationBookingBreadcrumbLabel = cache(
  async (id: string, locale: Locale) => {
    const breadcrumb = await runAdministration(
      "administration.booking-breadcrumb",
      (requestLocale) =>
        Effect.flatMap(decodeDotyposReservationRouteId(id), (bookingId) =>
          loadAdministrationBookingBreadcrumb(requestLocale, bookingId)
        )
    );
    return breadcrumb
      ? (breadcrumb.tableName ??
          formatAdministrationDateTime(breadcrumb.startsAt, locale))
      : undefined;
  }
);

const getAdministrationCustomerListInput = (
  searchParams: AdministrationSearchParams
) =>
  runAdministrationPage(
    "administration.customers-input",
    Effect.promise(() => searchParams).pipe(
      Effect.map(customerListQuery.parse)
    ),
    Layer.empty
  );

const loadAdministrationCustomerList = async (
  input: ReturnType<typeof getAdministrationCustomerListInput>
) => {
  const [resolvedInput, locale] = await Promise.all([
    input,
    getRequestLocale(),
  ]);
  return runAdministrationPage(
    "administration.customers",
    listAdministrationCustomers(locale, resolvedInput),
    Layer.empty
  );
};

export const loadAdministrationCustomersPage = (
  searchParams: AdministrationSearchParams
) => {
  const input = getAdministrationCustomerListInput(searchParams);
  return { input, result: loadAdministrationCustomerList(input) };
};

export const loadAdministrationCustomerReservations = async (
  customerId: string,
  searchParams: AdministrationSearchParams
) => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "administration.customer-reservations",
    Effect.gen(function* () {
      const decodedCustomerId = yield* decodeDotyposCustomerRouteId(customerId);
      const params = yield* Effect.promise(() => searchParams);
      return yield* listAdministrationCustomerReservations(locale, {
        customerId: decodedCustomerId,
        // The page falls back to the first, so decoding never fails.
        page: Option.getOrThrow(decodeCustomerReservationsPage(params))
          .reservationsPage,
      });
    }),
    Layer.empty
  );
};

export const loadAdministrationCustomerActivity = cache(
  async (customerId: DotyposCustomerId) => {
    const locale = await getRequestLocale();
    return runAdministrationPage(
      "administration.customer-activity",
      readAdministrationCustomerActivity(locale, customerId),
      Layer.empty
    );
  }
);

export const loadAdministrationCustomerReservationActivity = cache(
  async (customerId: DotyposCustomerId) => {
    const locale = await getRequestLocale();
    return runAdministrationPage(
      "administration.customer-reservation-activity",
      readAdministrationCustomerReservationActivity(locale, customerId),
      Layer.empty
    );
  }
);

/** What the customer detail page and its breadcrumb know of one Dotypos customer. */
export type AdministrationCustomerLookup =
  | {
      readonly kind: "found";
      /** The customer, named when it was read. */
      readonly customer: AdminDotyposCustomer;
    }
  /** Dotypos has no such customer, or it is deleted or expired. */
  | { readonly kind: "absent" }
  /** The Dotypos read failed; the failure is logged. */
  | { readonly kind: "unavailable" };

const unavailableCustomer: AdministrationCustomerLookup = {
  kind: "unavailable",
};

/**
 * One Dotypos customer, read once per request: the customer detail page and
 * its breadcrumb share the lookup. A failing read resolves to `unavailable`
 * rather than rejecting, so neither caller sees the other's failure.
 */
export const loadAdministrationCustomer = cache(
  async (customerId: DotyposCustomerId) => {
    const locale = await getRequestLocale();
    return runAdministrationPage(
      "administration.customer",
      findAdministrationCustomer(locale, customerId).pipe(
        Effect.map(
          Option.match({
            onNone: (): AdministrationCustomerLookup => ({ kind: "absent" }),
            onSome: (customer): AdministrationCustomerLookup => ({
              kind: "found",
              customer,
            }),
          })
        ),
        // The lookup is unavailable even when the directory itself can't start.
        Effect.catch((cause) =>
          Effect.logWarning("Customer administration details unavailable", {
            cause,
            customerId,
          }).pipe(Effect.as(unavailableCustomer))
        )
      ),
      Layer.empty
    );
  }
);

/** The customer's name for the breadcrumb, or none when the lookup found no customer. */
export const loadAdministrationCustomerBreadcrumbLabel = cache(
  async (customerId: DotyposCustomerId, locale: Locale) => {
    const lookup = await loadAdministrationCustomer(customerId);
    return Match.value(lookup).pipe(
      Match.discriminatorsExhaustive("kind")({
        found: ({ customer }) =>
          getAdministrationCustomerName(customer, locale),
        absent: () => undefined,
        unavailable: () => undefined,
      })
    );
  }
);

const getAdministrationOrderRange = async (
  searchParams: AdministrationSearchParams
) => orderListQuery.parse(await searchParams);

const loadAdministrationOrderList = async (
  range: ReturnType<typeof getAdministrationOrderRange>
) => {
  const resolvedRange = await range;
  const locale = await getRequestLocale();
  return runAdministrationService(
    "administration.orders",
    listPaymentOrders(locale, {
      fromTime: resolvedRange.fromTime,
      toTime: resolvedRange.toTime,
      maxRecords: 50,
    })
  );
};

export const loadAdministrationOrdersPage = (
  searchParams: AdministrationSearchParams
) => {
  const range = getAdministrationOrderRange(searchParams);
  return { range, result: loadAdministrationOrderList(range) };
};

export const loadAdministrationOrder = cache(async (orderId: string) => {
  const locale = await getRequestLocale();
  return runAdministrationService(
    "administration.order",
    Effect.flatMap(decodeNexiOrderRouteId(orderId), (decodedOrderId) =>
      loadPaymentOrder(locale, decodedOrderId)
    )
  );
});

const getAdministrationOperationListInput = async (
  searchParams: AdministrationSearchParams
) => operationListQuery.parse(await searchParams);

const loadAdministrationOperationList = async (
  criteria: ReturnType<typeof getAdministrationOperationListInput>
) => {
  const query = await criteria;
  const locale = await getRequestLocale();
  return runAdministrationService(
    "administration.operations",
    listPaymentOperations(locale, {
      fromTime: query.fromTime,
      toTime: query.toTime,
      maxRecords: 100,
      channel: query.channel,
      operationType: query.operationType,
    })
  );
};

export const loadAdministrationOperationsPage = (
  searchParams: AdministrationSearchParams
) => {
  const criteria = getAdministrationOperationListInput(searchParams);
  return { criteria, result: loadAdministrationOperationList(criteria) };
};

export const loadAdministrationOperation = cache(
  async (operationId: string) => {
    const locale = await getRequestLocale();
    return runAdministrationService(
      "administration.operation",
      Effect.flatMap(
        decodeNexiOperationRouteId(operationId),
        (decodedOperationId) => loadPaymentOperation(locale, decodedOperationId)
      )
    );
  }
);
