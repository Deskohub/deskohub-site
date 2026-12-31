import "server-only";

import type { DotyposCustomerId } from "@deskohub/dotypos";
import { Effect, Layer, Match, Option } from "effect";
import { cache } from "react";
import type { CurrentAdministrator } from "@/features/administrators/backend/current-administrator";
import {
  AdministrationRecordNotFound,
  runAdministrationPage,
} from "@/features/administrators/server/administration-request.server";
import type { Locale } from "@/features/i18n";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import { isAdminPassViewsOpen } from "@/features/passes/admin/pass-admin-access.server";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
import type { SearchParamsRecord } from "@/shared/utils/search-params";
import {
  type AdministrationReservationListInput,
  AdministrationService,
} from "./administration.service";
import { type BookingListQuery, bookingListQuery } from "./booking-list-query";
import type { AdminDotyposCustomer } from "./customer-identity";
import {
  type CustomerListQuery,
  customerListQuery,
} from "./customer-list-query";
import { getAdministrationCustomerName } from "./customer-presentation";
import {
  findAdministrationCustomer,
  findAdministrationCustomerRemote,
  listAdministrationCustomers,
  listAdministrationCustomersRemote,
  readAdministrationCustomerActivity,
  readAdministrationCustomerActivityRemote,
  readAdministrationCustomerReservationActivity,
  readAdministrationCustomerReservationActivityRemote,
} from "./customer-transport.server";
import { formatAdministrationDateTime } from "./formatters";
import {
  type OperationListQuery,
  operationListQuery,
} from "./operation-list-query";
import { type OrderListQuery, orderListQuery } from "./order-list-query";
import {
  listPaymentOperations,
  listPaymentOperationsRemote,
  listPaymentOrders,
  listPaymentOrdersRemote,
  loadPaymentOperation,
  loadPaymentOperationRemote,
  loadPaymentOrder,
  loadPaymentOrderRemote,
} from "./payment-administration-transport.server";
import {
  type ReservationListQuery,
  reservationListQuery,
} from "./reservation-list-query";
import { getAdministrationReservationProductTitle } from "./reservation-product";
import {
  countAdministrationReservationsNeedingStaff,
  countAdministrationReservationsNeedingStaffRemote,
  listAdministrationBookings,
  listAdministrationBookingsRemote,
  listAdministrationReservations,
  listAdministrationReservationsRemote,
  loadAdministrationBookingBreadcrumb,
  loadAdministrationBookingBreadcrumbRemote,
  loadAdministrationBookingDetail,
  loadAdministrationBookingDetailRemote,
  loadAdministrationReservationDetail,
  loadAdministrationReservationDetailRemote,
  loadAdministrationReservationProduct,
  loadAdministrationReservationProductRemote,
  readAdministrationOverview,
  readAdministrationOverviewRemote,
  readAdministrationReservationActivity,
  readAdministrationReservationActivityRemote,
  readAdministrationReservationOverview,
  readAdministrationReservationOverviewRemote,
} from "./reservation-reads-transport.server";
import {
  decodeDotyposReservationRouteId,
  decodeNexiOperationRouteId,
  decodeNexiOrderRouteId,
  decodeWorkspaceReservationRouteId,
} from "./route-identifiers.server";

export type AdministrationSearchParams = Promise<SearchParamsRecord>;

/** Runs an administration page read where the transport places it. */
const runAdministration = <A, E>(
  operation: string,
  read: (
    locale: Locale
  ) => Effect.Effect<A, E | AdministrationRecordNotFound, CurrentAdministrator>,
  installed?: (client: WorkspaceRpcClient) => Effect.Effect<NoInfer<A>, unknown>
) =>
  getRequestLocale().then((locale) =>
    runAdministrationPage(
      operation,
      read(locale),
      Layer.empty,
      installed ? { locale, query: installed } : undefined
    )
  );

/** Runs a read whose local side needs the administration service provided. */
const runAdministrationService = <A, E>(
  operation: string,
  read: Effect.Effect<
    A,
    E | AdministrationRecordNotFound,
    AdministrationService | CurrentAdministrator
  >,
  installed?: {
    readonly locale: Locale;
    readonly query: (
      client: WorkspaceRpcClient
    ) => Effect.Effect<NoInfer<A>, unknown>;
  }
) =>
  runAdministrationPage(operation, read, AdministrationService.Live, installed);

/** Fails as not found where a read answers null. */
const found = <A>(value: A | null) =>
  value === null
    ? Effect.fail(new AdministrationRecordNotFound())
    : Effect.succeed(value);

/**
 * Splits a single guarded installed list read into separate filter and result
 * promises so awaiting only one projection does not surface an unhandled
 * rejection on the sibling while both still reject when awaited.
 */
const splitInstalledPage = <Q, R>(
  loaded: Promise<{ readonly query: Q; readonly result: R }>
) => {
  const query = loaded.then((page) => page.query);
  const result = loaded.then((page) => page.result);
  void query.catch(() => undefined);
  void result.catch(() => undefined);
  return { query, result };
};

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
  runAdministration(
    "administration.overview",
    (locale) => readAdministrationOverview(locale, overviewSource),
    readAdministrationOverviewRemote
  );

export const loadAdministrationReservationAttention = cache(() =>
  runAdministration(
    "administration.reservation-attention",
    countAdministrationReservationsNeedingStaff,
    countAdministrationReservationsNeedingStaffRemote
  )
);

export const loadAdministrationReservationActivity = cache(() =>
  runAdministration(
    "administration.reservation-activity",
    readAdministrationReservationActivity,
    readAdministrationReservationActivityRemote
  )
);

export const loadAdministrationReservationOverview = () =>
  runAdministration(
    "administration.reservation-overview",
    (locale) => readAdministrationReservationOverview(locale, overviewSource),
    readAdministrationReservationOverviewRemote
  );

const parseReservationFilters = (searchParams: AdministrationSearchParams) =>
  Effect.promise(() => searchParams).pipe(
    Effect.map(reservationListQuery.parse)
  );

const getAdministrationReservationListInput = (
  searchParams: AdministrationSearchParams
) =>
  runAdministrationPage(
    "administration.reservations-input",
    parseReservationFilters(searchParams),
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

interface InstalledReservationsPage {
  readonly input: ReservationListQuery;
  readonly result: Effect.Success<
    ReturnType<WorkspaceRpcClient["listAdministrationReservations"]>
  >;
}

const loadInstalledAdministrationReservationsPage = async (
  searchParams: AdministrationSearchParams
) => {
  const locale = await getRequestLocale();
  // Only the protected list RPC can release the filters as well as the results.
  // Losing the installation must never expose an unverified local query.
  const unavailable: Effect.Effect<
    InstalledReservationsPage,
    AdministrationRecordNotFound
  > = Effect.fail(new AdministrationRecordNotFound());
  return runAdministrationPage(
    "administration.reservations",
    unavailable,
    Layer.empty,
    {
      locale,
      query: Effect.fn(function* (client: WorkspaceRpcClient) {
        const input = yield* parseReservationFilters(searchParams);
        const result =
          yield* listAdministrationReservationsRemote(input)(client);
        return { input, result };
      }),
    }
  );
};

export const loadAdministrationReservationsPage = (
  searchParams: AdministrationSearchParams
) => {
  if (currentPreviewFrontendRequest() !== undefined) {
    const loaded = loadInstalledAdministrationReservationsPage(searchParams);
    const input = loaded.then(({ input }) => input);
    const result = loaded.then(({ result }) => result);
    // Both projections reflect one guarded backend read; mark each projection
    // handled so a caller awaiting only one does not surface an unhandled
    // rejection on the sibling while both still reject when awaited.
    void input.catch(() => undefined);
    void result.catch(() => undefined);
    return { input, result };
  }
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
    }),
    Effect.fn(function* (client) {
      const reservationId = yield* decodeWorkspaceReservationRouteId(id);
      return yield* found(
        yield* loadAdministrationReservationDetailRemote(reservationId)(client)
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
        ),
      (client) =>
        Effect.flatMap(decodeWorkspaceReservationRouteId(id), (reservationId) =>
          loadAdministrationReservationProductRemote(reservationId)(client)
        )
    );
    return product && getAdministrationReservationProductTitle(product, locale);
  }
);

const parseBookingFilters = (searchParams: AdministrationSearchParams) =>
  Effect.promise(() => searchParams).pipe(Effect.map(bookingListQuery.parse));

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

interface InstalledBookingsPage {
  readonly query: BookingListQuery;
  readonly result: Effect.Success<
    ReturnType<WorkspaceRpcClient["listAdministrationBookings"]>
  >;
}

const loadInstalledAdministrationBookingsPage = (
  searchParams: AdministrationSearchParams
) =>
  runAdministration<InstalledBookingsPage, never>(
    "administration.bookings",
    () => Effect.fail(new AdministrationRecordNotFound()),
    Effect.fn(function* (client: WorkspaceRpcClient) {
      const query = yield* parseBookingFilters(searchParams);
      const result = yield* listAdministrationBookingsRemote(query)(client);
      return { query, result };
    })
  );

export const loadAdministrationBookingsPage = (
  searchParams: AdministrationSearchParams
) => {
  if (currentPreviewFrontendRequest() !== undefined) {
    const { query: input, result } = splitInstalledPage(
      loadInstalledAdministrationBookingsPage(searchParams)
    );
    return { input, result };
  }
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
    }),
    Effect.fn(function* (client) {
      const bookingId = yield* decodeDotyposReservationRouteId(id);
      return yield* found(
        yield* loadAdministrationBookingDetailRemote(bookingId)(client)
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
        ),
      (client) =>
        Effect.flatMap(decodeDotyposReservationRouteId(id), (bookingId) =>
          loadAdministrationBookingBreadcrumbRemote(bookingId)(client)
        )
    );
    return breadcrumb
      ? (breadcrumb.tableName ??
          formatAdministrationDateTime(breadcrumb.startsAt, locale))
      : undefined;
  }
);

const parseCustomerFilters = (searchParams: AdministrationSearchParams) =>
  Effect.promise(() => searchParams).pipe(Effect.map(customerListQuery.parse));

const getAdministrationCustomerListInput = (
  searchParams: AdministrationSearchParams
) =>
  runAdministrationPage(
    "administration.customers-input",
    parseCustomerFilters(searchParams),
    Layer.empty
  );

const loadAdministrationCustomerList = async (
  input: ReturnType<typeof getAdministrationCustomerListInput>
) => {
  const resolvedInput = await input;
  return runAdministration("administration.customers", (locale) =>
    listAdministrationCustomers(locale, resolvedInput)
  );
};

interface InstalledCustomersPage {
  readonly input: CustomerListQuery;
  readonly result: Effect.Success<
    ReturnType<WorkspaceRpcClient["listAdministrationCustomers"]>
  >;
}

/** The filters and rows of one protected read; the website reads neither itself. */
const loadInstalledAdministrationCustomersPage = (
  searchParams: AdministrationSearchParams
) =>
  runAdministration<InstalledCustomersPage, never>(
    "administration.customers",
    () => Effect.fail(new AdministrationRecordNotFound()),
    Effect.fn(function* (client: WorkspaceRpcClient) {
      const input = yield* parseCustomerFilters(searchParams);
      const result = yield* listAdministrationCustomersRemote(input)(client);
      return { input, result };
    })
  );

export const loadAdministrationCustomersPage = (
  searchParams: AdministrationSearchParams
) => {
  if (currentPreviewFrontendRequest() !== undefined) {
    const loaded = loadInstalledAdministrationCustomersPage(searchParams);
    const input = loaded.then(({ input }) => input);
    const result = loaded.then(({ result }) => result);
    // A caller that awaits only one projection must not leave the other's
    // rejection unhandled. Both still reject when awaited.
    void input.catch(() => undefined);
    void result.catch(() => undefined);
    return { input, result };
  }
  const input = getAdministrationCustomerListInput(searchParams);
  return { input, result: loadAdministrationCustomerList(input) };
};

export const loadAdministrationCustomerActivity = cache(
  (customerId: DotyposCustomerId) =>
    runAdministration(
      "administration.customer-activity",
      (locale) => readAdministrationCustomerActivity(locale, customerId),
      readAdministrationCustomerActivityRemote(customerId)
    )
);

export const loadAdministrationCustomerReservationActivity = cache(
  (customerId: DotyposCustomerId) =>
    runAdministration(
      "administration.customer-reservation-activity",
      (locale) =>
        readAdministrationCustomerReservationActivity(locale, customerId),
      readAdministrationCustomerReservationActivityRemote(customerId)
    )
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

const toCustomerLookup = Option.match({
  onNone: (): AdministrationCustomerLookup => ({ kind: "absent" }),
  onSome: (customer: AdminDotyposCustomer): AdministrationCustomerLookup => ({
    kind: "found",
    customer,
  }),
});

const customerUnavailable =
  (customerId: DotyposCustomerId) =>
  <E>(cause: E) =>
    Effect.logWarning("Customer administration details unavailable", {
      cause,
      customerId,
    }).pipe(Effect.as(unavailableCustomer));

/**
 * One Dotypos customer, read once per request: the customer detail page and
 * its breadcrumb share the lookup. A failing read resolves to `unavailable`
 * rather than rejecting, so neither caller sees the other's failure. In an
 * installed preview only the paired API's own answer about its records does:
 * a caller or connection it couldn't confirm still refuses the page.
 */
export const loadAdministrationCustomer = cache(
  (customerId: DotyposCustomerId) =>
    runAdministration(
      "administration.customer",
      (locale) =>
        findAdministrationCustomer(locale, customerId).pipe(
          Effect.map(toCustomerLookup),
          // The lookup is unavailable even when the directory itself can't start.
          Effect.catch(customerUnavailable(customerId))
        ),
      (client) =>
        findAdministrationCustomerRemote(customerId)(client).pipe(
          Effect.map(toCustomerLookup),
          Effect.catchTag(
            "AdminCustomersUnavailable",
            customerUnavailable(customerId)
          )
        )
    )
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

const parseOrderRange = (searchParams: AdministrationSearchParams) =>
  Effect.promise(() => searchParams).pipe(Effect.map(orderListQuery.parse));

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

interface InstalledOrdersPage {
  readonly query: OrderListQuery;
  readonly result: Effect.Success<
    ReturnType<ReturnType<typeof listPaymentOrdersRemote>>
  >;
}

const loadInstalledAdministrationOrdersPage = (
  searchParams: AdministrationSearchParams
) =>
  runAdministration<InstalledOrdersPage, never>(
    "administration.orders",
    () => Effect.fail(new AdministrationRecordNotFound()),
    Effect.fn(function* (client: WorkspaceRpcClient) {
      const query = yield* parseOrderRange(searchParams);
      const result = yield* listPaymentOrdersRemote({
        fromTime: query.fromTime,
        toTime: query.toTime,
        maxRecords: 50,
      })(client);
      return { query, result };
    })
  );

export const loadAdministrationOrdersPage = (
  searchParams: AdministrationSearchParams
) => {
  if (currentPreviewFrontendRequest() !== undefined) {
    const { query: range, result } = splitInstalledPage(
      loadInstalledAdministrationOrdersPage(searchParams)
    );
    return { range, result };
  }
  const range = getAdministrationOrderRange(searchParams);
  return { range, result: loadAdministrationOrderList(range) };
};

export const loadAdministrationOrder = cache(async (orderId: string) => {
  const locale = await getRequestLocale();
  return runAdministrationService(
    "administration.order",
    Effect.flatMap(decodeNexiOrderRouteId(orderId), (decodedOrderId) =>
      loadPaymentOrder(locale, decodedOrderId)
    ),
    {
      locale,
      query: (client) =>
        Effect.flatMap(decodeNexiOrderRouteId(orderId), (decodedOrderId) =>
          loadPaymentOrderRemote(decodedOrderId)(client)
        ),
    }
  );
});

const parseOperationFilters = (searchParams: AdministrationSearchParams) =>
  Effect.promise(() => searchParams).pipe(Effect.map(operationListQuery.parse));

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

interface InstalledOperationsPage {
  readonly query: OperationListQuery;
  readonly result: Effect.Success<
    ReturnType<ReturnType<typeof listPaymentOperationsRemote>>
  >;
}

const loadInstalledAdministrationOperationsPage = (
  searchParams: AdministrationSearchParams
) =>
  runAdministration<InstalledOperationsPage, never>(
    "administration.operations",
    () => Effect.fail(new AdministrationRecordNotFound()),
    Effect.fn(function* (client: WorkspaceRpcClient) {
      const query = yield* parseOperationFilters(searchParams);
      const result = yield* listPaymentOperationsRemote({
        fromTime: query.fromTime,
        toTime: query.toTime,
        maxRecords: 100,
        channel: query.channel,
        operationType: query.operationType,
      })(client);
      return { query, result };
    })
  );

export const loadAdministrationOperationsPage = (
  searchParams: AdministrationSearchParams
) => {
  if (currentPreviewFrontendRequest() !== undefined) {
    const { query: criteria, result } = splitInstalledPage(
      loadInstalledAdministrationOperationsPage(searchParams)
    );
    return { criteria, result };
  }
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
      ),
      {
        locale,
        query: (client) =>
          Effect.flatMap(
            decodeNexiOperationRouteId(operationId),
            (decodedOperationId) =>
              loadPaymentOperationRemote(decodedOperationId)(client)
          ),
      }
    );
  }
);
