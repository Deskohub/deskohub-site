import type { PhoneNumber } from "@deskohub/phone-number";
import {
  Clock,
  Context,
  Data,
  DateTime,
  Effect,
  flow,
  identity,
  Layer,
  Match,
  Option,
  Order,
  Predicate,
  Ref,
  Schedule,
  Schema,
  Struct,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { DotyposRuntimeConfig } from "../config";
import {
  appendCustomerProvisioningMarker,
  hasCustomerProvisioningMarker,
  isCustomerProvisioningId,
} from "../customer-provisioning-marker";
import {
  type DotyposConditionalWriteFailure,
  type DotyposOperation,
  type DotyposReadFailure,
  DotyposRejected,
  type DotyposRequest,
  type DotyposReservationBookingField,
  DotyposReservationCancelledError,
  DotyposReservationNotRestorable,
  DotyposUnavailable,
  DotyposUncertain,
  DotyposVersionConflict,
  type DotyposWriteFailure,
} from "../errors";
import {
  type CreateCustomerRequest,
  type CreateReservationRequest,
  ReservationWriteRecord,
  type UpdateCustomerRequest,
  type UpdateReservationRequest,
} from "../generated/effect.gen";
import {
  type DotyposTimestamp,
  DotyposTimestampFromString,
  formatDotyposTimestamp,
} from "../timestamp";
import type {
  CreateDotyposReservationInput,
  DotyposCategory,
  DotyposCategoryId,
  DotyposCustomer,
  DotyposCustomerId,
  DotyposCustomerWriteRecord,
  DotyposDiscountGroup,
  DotyposDiscountGroupId,
  DotyposProduct,
  DotyposReservation,
  DotyposReservationBooking,
  DotyposReservationId,
  DotyposReservationInterval,
  DotyposTable,
  ReassignDotyposReservationCustomerInput,
  RestoreDotyposReservationInput,
  SetMatchingDotyposReservationStatusInput,
  UpdateDotyposReservationInput,
} from "../types";
import {
  DotyposCategorySchema,
  DotyposCustomerIdSchema,
  DotyposCustomerSchema,
  DotyposCustomerWriteRecordSchema,
  DotyposDiscountGroupIdSchema,
  DotyposDiscountGroupSchema,
  DotyposProductSchema,
  DotyposReservationIdSchema,
  DotyposReservationSchema,
  DotyposTableIdSchema,
  DotyposTableSchema,
} from "../types";
import { toCustomerEmailIdentity } from "../utils/customer-email";
import { customerLifecycle } from "../utils/customer-lifecycle";
import {
  DotyposAccessToken,
  DotyposGeneratedClient,
  DotyposRequestDispatch,
  isStrongEtag,
  toDotyposWireFailure,
} from "./api";
import {
  classifyWireFailure,
  type DotyposCall,
  dotyposInvalidRequest,
  dotyposInvalidResponse,
  dotyposTimeout,
} from "./failure-classification";
import { type DotyposIdReadOptions, readByIds } from "./id-reads";
import {
  type DotyposAttemptFailure,
  type DotyposRequestFailure,
  getDotyposRequestPolicy,
  keepUncertainty,
  retryDotyposRequest,
} from "./request-profiles";

export type ReservationListOptions = {
  readonly customerId?: DotyposCustomerId;
  readonly startsAtOrAfter?: string;
  readonly startsBefore?: string;
  readonly order?: "startDateAscending" | "startDateDescending";
};

export type ReservationPage = {
  readonly reservations: readonly DotyposReservation[];
  readonly nextPage: Option.Option<number>;
};

/**
 * Which customers a change listing reads, by `versionDate`. Dated selections
 * list customers ordered by `versionDate`. A single version date and the
 * undated customers are listed ordered by `created`, from `createdFrom` on
 * when it is set. Dotypos can't sort by `id`, and compares timestamps at
 * microsecond precision.
 */
export type CustomerVersionSelection = Data.TaggedEnum<{
  Dated: Record<never, never>;
  ChangedFrom: { readonly versionDate: DotyposTimestamp };
  ChangedAfter: { readonly versionDate: DotyposTimestamp };
  ChangedAt: {
    readonly versionDate: DotyposTimestamp;
    readonly createdFrom: Option.Option<DotyposTimestamp>;
  };
  Undated: { readonly createdFrom: Option.Option<DotyposTimestamp> };
}>;

export const CustomerVersionSelection =
  Data.taggedEnum<CustomerVersionSelection>();

export type CustomerChangesOptions = {
  readonly selection: CustomerVersionSelection;
};

export type CustomerChanges = {
  /** Customers in the selection's order, deleted ones included. */
  readonly customers: readonly DotyposCustomer[];
  readonly hasMore: boolean;
};

/** Dotypos serves at most this many records per list page. */
export const dotyposMaximumPageSize = 100;

type DotyposPage<A> = {
  readonly data?: readonly A[];
  readonly lastPage?: string;
  readonly nextPage?: string | null;
};

const isNotFound = (failure: DotyposAttemptFailure) =>
  failure._tag === "DotyposRejected" && failure.reason === "not-found";

const isDotyposUncertain = Schema.is(DotyposUncertain);

/** A replayed PATCH of `request` that met 412 after an uncertain attempt. */
const isReplayConflict =
  (request: "reservation.patch" | "customer.patch") =>
  <E>(failure: E | DotyposUncertain): failure is DotyposUncertain =>
    isDotyposUncertain(failure) &&
    failure.reason === "conflict-after-replay" &&
    failure.request === request;

/**
 * Reads the addressed record as some, or none when Dotypos answers 404 for
 * it. Only the record's own request counts: the access-token request never
 * classifies as not-found, and a nested read of another record names its own
 * request, so their failures still fail.
 */
const noneWhenNotFound =
  (request: "customer.get" | "reservation.get") =>
  <A, E extends DotyposReadFailure, R>(
    effect: Effect.Effect<A, E, R>
  ): Effect.Effect<Option.Option<A>, E, R> =>
    effect.pipe(
      Effect.map(Option.some),
      Effect.catchIf(
        (failure) => isNotFound(failure) && failure.request === request,
        () => Effect.succeed(Option.none<A>())
      )
    );

/**
 * Compatibility: an access-token 404 stays DotyposRejected{unauthorized} but
 * still reads as an empty first list page, as every 404 did before the
 * outcome tags.
 */
const isAccessTokenNotFound = (failure: DotyposAttemptFailure) =>
  failure._tag === "DotyposRejected" &&
  failure.reason === "unauthorized" &&
  failure.httpStatus === 404;

/** Dotypos answers a list page without records with 404. */
const emptyFirstPageWhenNotFound =
  (page: number) =>
  <A, E extends DotyposAttemptFailure, R>(
    effect: Effect.Effect<DotyposPage<A>, E, R>
  ): Effect.Effect<DotyposPage<A>, E, R> =>
    effect.pipe(
      Effect.catchIf(
        (failure) =>
          page === 1 && (isNotFound(failure) || isAccessTokenNotFound(failure)),
        () => Effect.succeed({ data: [] })
      )
    );

export const validateReservationInterval = (
  interval: DotyposReservationInterval,
  operation: DotyposOperation
): Effect.Effect<void, DotyposRejected> => {
  const startDate = interval.startDate.getTime();
  const endDate = interval.endDate.getTime();

  if (Number.isNaN(startDate) || Number.isNaN(endDate)) {
    return Effect.fail(
      dotyposInvalidRequest(operation, "Reservation dates must be valid")
    );
  }

  if (endDate <= startDate) {
    return Effect.fail(
      dotyposInvalidRequest(
        operation,
        "Reservation end date must be after start date"
      )
    );
  }

  return Effect.void;
};

const getActiveReservationOverlapFilter = (
  interval: DotyposReservationInterval,
  operation: DotyposOperation
) =>
  validateReservationInterval(interval, operation).pipe(
    Effect.as(
      [
        "status|in|NEW,CONFIRMED",
        `startDate|lt|${interval.endDate.getTime()}`,
        `endDate|gt|${interval.startDate.getTime()}`,
      ].join(";")
    )
  );

const customerVersionQuery = (
  selection: CustomerVersionSelection
): { readonly filters: readonly string[]; readonly sort: string } =>
  Match.valueTags(selection, {
    Dated: () => ({ filters: ["versionDate|eq|notnull"], sort: "versionDate" }),
    ChangedFrom: ({ versionDate }) => ({
      filters: [`versionDate|gteq|${formatDotyposTimestamp(versionDate)}`],
      sort: "versionDate",
    }),
    ChangedAfter: ({ versionDate }) => ({
      filters: [`versionDate|gt|${formatDotyposTimestamp(versionDate)}`],
      sort: "versionDate",
    }),
    ChangedAt: ({ versionDate, createdFrom }) => ({
      filters: [
        `versionDate|eq|${formatDotyposTimestamp(versionDate)}`,
        ...createdFromFilter(createdFrom),
      ],
      sort: "created",
    }),
    Undated: ({ createdFrom }) => ({
      filters: ["versionDate|eq|null", ...createdFromFilter(createdFrom)],
      sort: "created",
    }),
  });

const createdFromFilter = (createdFrom: Option.Option<DotyposTimestamp>) =>
  Option.match(createdFrom, {
    onNone: () => [],
    onSome: (created) => [`created|gteq|${formatDotyposTimestamp(created)}`],
  });

type ReservationListQuery = {
  readonly filter?: string;
  readonly sort?: string;
};

/** The reservation list request's filter and sort. */
export const reservationListQuery = (
  options: ReservationListOptions,
  operation: DotyposOperation
): Effect.Effect<ReservationListQuery, DotyposRejected> => {
  const filterValues = [
    options.customerId,
    options.startsAtOrAfter,
    options.startsBefore,
  ].filter((value): value is string => value !== undefined);

  if (filterValues.some((value) => !value.trim() || /[|;]/.test(value))) {
    return Effect.fail(
      dotyposInvalidRequest(
        operation,
        "Reservation filters contain an invalid value"
      )
    );
  }

  const filter = [
    options.customerId && `_customerId|eq|${options.customerId}`,
    options.startsAtOrAfter && `startDate|gteq|${options.startsAtOrAfter}`,
    options.startsBefore && `startDate|lt|${options.startsBefore}`,
  ]
    .filter((value): value is string => Boolean(value))
    .join(";");

  return Effect.succeed({
    ...(filter && { filter }),
    ...(options.order && {
      sort: options.order === "startDateAscending" ? "startDate" : "-startDate",
    }),
  });
};

const singleIdPage = <A>(
  page: DotyposPage<A>,
  call: DotyposCall<"customers.page" | "reservations.page">
) =>
  getNextDotyposPageNumber({
    currentPage: 1,
    nextPage: page.nextPage,
    call,
  }).pipe(
    Effect.filterOrFail(
      (next) =>
        next === undefined &&
        !(page.lastPage !== undefined && Number(page.lastPage) > 1),
      () =>
        dotyposInvalidResponse(call, {
          message: "Dotypos paged an id-filtered read",
        })
    ),
    Effect.as(page.data ?? [])
  );

export const validateReservationPageNumber = (
  page: number,
  operation: DotyposOperation
): Effect.Effect<void, DotyposRejected> =>
  Number.isSafeInteger(page) && page >= 1
    ? Effect.void
    : Effect.fail(
        dotyposInvalidRequest(
          operation,
          "Reservation page must be a positive integer"
        )
      );

const getNextDotyposPageNumber = <Request extends DotyposRequest>(input: {
  readonly currentPage: number;
  readonly nextPage: string | null | undefined;
  readonly call: DotyposCall<Request>;
}) =>
  Effect.succeed(
    Option.fromNullishOr(input.nextPage).pipe(
      Option.map(Number),
      Option.getOrUndefined
    )
  ).pipe(
    Effect.filterOrFail(
      (pageNumber) =>
        pageNumber === undefined ||
        (Number.isSafeInteger(pageNumber) && pageNumber > input.currentPage),
      () =>
        dotyposInvalidResponse(input.call, {
          message: `Dotypos returned an invalid next page: ${input.nextPage}`,
        })
    )
  );

type DotyposPageLoad<A, E, R, Request extends DotyposRequest> = {
  readonly loadPage: (page: number) => Effect.Effect<DotyposPage<A>, E, R>;
  readonly call: DotyposCall<Request>;
};

type DotyposPages<A> = {
  readonly items: readonly A[];
  readonly pageCount: number;
};

/**
 * Reads every page in order. The cursor and the items read so far live with
 * the returned effect, so a retry around it resumes at the page that failed
 * (the `resume` pagination of `getDotyposRequestWorstCase(...).pagedLoad`).
 */
const loadDotyposPages = <A, E, R, Request extends DotyposRequest>(
  input: DotyposPageLoad<A, E, R, Request>
): Effect.Effect<DotyposPages<A>, E | DotyposRequestFailure<Request>, R> => {
  const items: A[] = [];
  let currentPage = 1;
  let pageCount = 0;
  let hasNextPage = true;

  return Effect.whileLoop({
    while: () => hasNextPage,
    body: () =>
      input.loadPage(currentPage).pipe(
        Effect.bindTo("page"),
        Effect.bind("nextPage", ({ page }) =>
          getNextDotyposPageNumber({
            currentPage,
            nextPage: page.nextPage,
            call: input.call,
          })
        )
      ),
    step: ({ nextPage, page }) => {
      items.push(...(page.data ?? []));
      pageCount += 1;
      hasNextPage = nextPage !== undefined;
      if (nextPage !== undefined) currentPage = nextPage;
    },
  }).pipe(Effect.map(() => ({ items, pageCount })));
};

const loadAllDotyposPages = <A, E, R, Request extends DotyposRequest>(
  input: DotyposPageLoad<A, E, R, Request>
): Effect.Effect<readonly A[], E | DotyposRequestFailure<Request>, R> =>
  loadDotyposPages(input).pipe(Effect.map(({ items }) => items));

export type CustomerLookupField = "email" | "phone";

export type DotyposCustomerLookupData = {
  firstName: string;
  lastName?: string;
  email?: string;
  phone?: PhoneNumber;
};

export type DotyposCustomerDiscountGroup = {
  readonly discountGroupId: DotyposDiscountGroupId;
  readonly discountPercent: DotyposDiscountGroup["discountPercent"];
};

export type DotyposCustomerBillingDetails = {
  readonly addressLine1: string;
  readonly addressLine2: string;
  readonly city: string;
  readonly zip: string;
  readonly country: string;
  readonly companyName: string;
  readonly companyId: string;
  readonly vatId: string;
};

/** Customer details a write sets. A write without a phone leaves the stored phone alone. */
export type DotyposCustomerDetails = DotyposCustomerBillingDetails & {
  readonly firstName: string;
  readonly lastName: string;
  readonly email: string;
  readonly phone?: PhoneNumber;
};

/**
 * A customer's own profile edit. Every field is written; the email is not
 * part of it. A blank phone explicitly clears the stored phone.
 */
export type DotyposCustomerProfile = DotyposCustomerBillingDetails & {
  readonly firstName: string;
  readonly lastName: string;
  readonly phone: PhoneNumber | "";
};

/** A customer text field a details write always sets. */
type CustomerDetailTextField = Exclude<keyof DotyposCustomerDetails, "phone">;

/** Every billing detail field; the type check keeps the list complete. */
const customerBillingDetailFieldSet = {
  addressLine1: true,
  addressLine2: true,
  city: true,
  zip: true,
  country: true,
  companyName: true,
  companyId: true,
  vatId: true,
} as const satisfies {
  readonly [Field in keyof DotyposCustomerBillingDetails]: true;
};

/** Every customer detail text field; the type check keeps the list complete. */
const customerDetailTextFields = Struct.keys({
  ...customerBillingDetailFieldSet,
  firstName: true,
  lastName: true,
  email: true,
} as const satisfies { readonly [Field in CustomerDetailTextField]: true });

/**
 * Whether a customer holds each text field exactly as written. An empty
 * value also matches a field Dotypos leaves missing or null.
 */
const holdsCustomerText =
  <Field extends CustomerDetailTextField>(
    fields: readonly Field[],
    written: { readonly [Key in Field]: string }
  ) =>
  (customer: DotyposCustomer) =>
    fields.every((field) => (customer[field] ?? "") === written[field]);

const holdsCustomerBillingDetails = (details: DotyposCustomerBillingDetails) =>
  holdsCustomerText(Struct.keys(customerBillingDetailFieldSet), details);

/**
 * Whether a customer holds a details write: every text field as
 * holdsCustomerText checks it, and the phone exactly only when the write
 * includes one. A write without a phone leaves the stored phone alone, so
 * any stored phone holds it.
 */
const holdsCustomerDetails = (details: DotyposCustomerDetails) => {
  const holdsText = holdsCustomerText(customerDetailTextFields, details);
  return (customer: DotyposCustomer) =>
    holdsText(customer) &&
    (details.phone === undefined || customer.phone === details.phone);
};

/** Every customer profile text field; the type check keeps the list complete. */
const customerProfileTextFields = Struct.keys({
  ...customerBillingDetailFieldSet,
  firstName: true,
  lastName: true,
} as const satisfies {
  readonly [Field in Exclude<keyof DotyposCustomerProfile, "phone">]: true;
});

/**
 * Whether a customer that is not deleted holds a profile write: every text
 * field as holdsCustomerText checks it, and the written phone exactly, where a
 * blank phone also matches a missing or null one.
 */
const holdsCustomerProfile = (profile: DotyposCustomerProfile) => {
  const holdsText = holdsCustomerText(customerProfileTextFields, profile);
  return (customer: DotyposCustomer) =>
    !customer.deleted &&
    holdsText(customer) &&
    (customer.phone ?? "") === profile.phone;
};

/** The trimmed profile an update writes. */
const toCustomerProfileUpdate = (
  profile: DotyposCustomerProfile
): DotyposCustomerProfile => ({
  addressLine1: profile.addressLine1.trim(),
  addressLine2: profile.addressLine2.trim(),
  city: profile.city.trim(),
  companyId: profile.companyId.trim(),
  companyName: profile.companyName.trim(),
  country: profile.country.trim(),
  firstName: profile.firstName.trim(),
  lastName: profile.lastName.trim(),
  phone: profile.phone,
  vatId: profile.vatId.trim(),
  zip: profile.zip.trim(),
});

/**
 * How far in the past an expiration sets the expiry, so the customer reads
 * as expired at once despite clock skew between Workspace and Dotypos.
 */
const customerExpiryLeadMilliseconds = 60_000;

/**
 * The trimmed details an update writes. An absent phone is left out so the
 * phone stored in Dotypos stays untouched; clearing it requires an explicit
 * provider patch.
 */
const toCustomerDetailsUpdate = (
  details: DotyposCustomerDetails
): DotyposCustomerDetails => ({
  addressLine1: details.addressLine1.trim(),
  addressLine2: details.addressLine2.trim(),
  city: details.city.trim(),
  companyId: details.companyId.trim(),
  companyName: details.companyName.trim(),
  country: details.country.trim(),
  email: details.email.trim(),
  firstName: details.firstName.trim(),
  lastName: details.lastName.trim(),
  ...(details.phone && { phone: details.phone }),
  vatId: details.vatId.trim(),
  zip: details.zip.trim(),
});

export type FindCustomerOptions = {
  readonly lookupFields?: readonly CustomerLookupField[];
};

export type FindCustomerResult = Data.TaggedEnum<{
  /**
   * `customer` is the one current match, or the one that expired last when
   * none is current. `matches` also holds the other expired ones.
   */
  Matched: {
    readonly customer: DotyposCustomer;
    readonly matches: readonly DotyposCustomer[];
  };
  NotFound: {
    readonly matches: readonly [];
  };
  Ambiguous: {
    readonly matches: readonly [
      DotyposCustomer,
      DotyposCustomer,
      ...DotyposCustomer[],
    ];
  };
  Deleted: {
    readonly matches: readonly DotyposCustomer[];
  };
}>;

export const FindCustomerResult = Data.taggedEnum<FindCustomerResult>();

/**
 * Restored: this call moved the cancelled reservation to CONFIRMED.
 * AlreadyConfirmed: Dotypos already held it CONFIRMED with the expected
 * booking, as after an earlier restore, so nothing was written.
 */
export type RestoreCancelledReservationResult = Data.TaggedEnum<{
  Restored: { readonly reservation: DotyposReservation };
  AlreadyConfirmed: { readonly reservation: DotyposReservation };
}>;

export const RestoreCancelledReservationResult =
  Data.taggedEnum<RestoreCancelledReservationResult>();

const defaultCustomerLookupFields: readonly CustomerLookupField[] = [
  "email",
  "phone",
];

const normalizeCustomerLookupData = (
  customerData: DotyposCustomerLookupData
): DotyposCustomerLookupData => ({
  ...customerData,
  email: customerData.email?.trim() || undefined,
});

/**
 * Customers own one mailbox regardless of how its address was cased, so
 * customer identity compares emails case-insensitively. Dotypos' `like`
 * filter is a case-insensitive substring match (`ILIKE '%value%'`), so the
 * provider search returns every case variant and longer addresses that
 * contain the value; only a whole-address match identifies the customer.
 */
const hasCustomerEmail = (customer: DotyposCustomer, email: string) =>
  customer.email != null &&
  toCustomerEmailIdentity(customer.email) === toCustomerEmailIdentity(email);

/** Normalizes an identifier the caller passed, before any request. */
const normalizeInputIdentifier = <A>(
  schema: Schema.Decoder<A>,
  value: string,
  label: string,
  operation: DotyposOperation
) =>
  Schema.decodeUnknownEffect(schema)(value.trim()).pipe(
    Effect.mapError((cause) =>
      dotyposInvalidRequest(operation, `${label} is required`, cause)
    )
  );

/** The booking with trimmed identifiers, or DotyposRejected{invalid-request} for one Dotypos can't book. */
export const normalizeReservationBooking = (
  booking: DotyposReservationBooking,
  operation: DotyposOperation
): Effect.Effect<DotyposReservationBooking, DotyposRejected> =>
  Effect.gen(function* () {
    const customerId = yield* normalizeInputIdentifier(
      DotyposCustomerIdSchema,
      booking.customerId,
      "Customer ID",
      operation
    );
    const tableId = yield* normalizeInputIdentifier(
      DotyposTableIdSchema,
      booking.tableId,
      "Table ID",
      operation
    );

    if (!Number.isInteger(booking.seats) || booking.seats <= 0) {
      return yield* dotyposInvalidRequest(
        operation,
        "Reservation seats must be a positive integer"
      );
    }

    yield* validateReservationInterval(booking, operation);

    return {
      customerId,
      tableId,
      seats: booking.seats,
      startDate: booking.startDate,
      endDate: booking.endDate,
    };
  });

/** The facts in which `reservation` books something other than `booking`. */
const changedBookingFields = (
  reservation: DotyposReservation,
  booking: DotyposReservationBooking,
  sameInstant = (read: string, expected: Date) =>
    Date.parse(read) === expected.getTime()
): readonly DotyposReservationBookingField[] =>
  (
    [
      ["customer", reservation._customerId === booking.customerId],
      ["table", reservation._tableId === booking.tableId],
      ["start", sameInstant(reservation.startDate, booking.startDate)],
      ["end", sameInstant(reservation.endDate, booking.endDate)],
      ["seats", Number(reservation.seats) === booking.seats],
    ] as const
  ).flatMap(([field, matches]) => (matches ? [] : [field]));

const decodeReservationInstant = Schema.decodeOption(
  DotyposTimestampFromString
);
type ReservationWithEtag = {
  readonly etag: string | undefined;
  readonly reservation: DotyposReservation;
};

const sameReservationInstant = (read: string, expected: Date) =>
  Option.exists(
    decodeReservationInstant(read),
    (microseconds) => microseconds === BigInt(expected.getTime()) * BigInt(1000)
  );

const matchesReservationBooking = (
  reservation: DotyposReservation,
  {
    reservationId,
    expectedBooking,
    expectedNoteLine,
  }: Pick<
    SetMatchingDotyposReservationStatusInput,
    "reservationId" | "expectedBooking" | "expectedNoteLine"
  >
) =>
  reservation.id === reservationId &&
  changedBookingFields(reservation, expectedBooking, sameReservationInstant)
    .length === 0 &&
  expectedNoteLine.trim().length > 0 &&
  reservation.note?.split("\n").includes(expectedNoteLine) === true;

/** A conditional status change checks its booking, marker, and any required source status. */
export const verifyReservationStatusTransition = (
  reservation: DotyposReservation,
  booking: DotyposReservationBooking,
  {
    status,
    expectedNoteLine,
    expectedCurrentStatus,
    reservationId,
  }: Pick<
    SetMatchingDotyposReservationStatusInput,
    "status" | "expectedNoteLine" | "expectedCurrentStatus" | "reservationId"
  >
): Effect.Effect<Option.Option<DotyposReservation>, DotyposVersionConflict> => {
  const alreadyCancelled =
    reservation.id === reservationId &&
    reservation.status === "CANCELLED" &&
    status === "CANCELLED";
  if (alreadyCancelled && expectedCurrentStatus === undefined) {
    return Effect.succeedSome(reservation);
  }
  if (
    (!alreadyCancelled && reservation.status === "CANCELLED") ||
    (expectedCurrentStatus !== undefined &&
      reservation.status !== status &&
      reservation.status !== expectedCurrentStatus) ||
    !matchesReservationBooking(reservation, {
      reservationId,
      expectedBooking: booking,
      expectedNoteLine,
    })
  ) {
    return Effect.fail(
      new DotyposVersionConflict({
        operation: "setReservationStatusIfMatches",
        message:
          "The Dotypos reservation no longer matches the expected booking.",
      })
    );
  }
  return reservation.status === status
    ? Effect.succeedSome(reservation)
    : Effect.succeedNone;
};

export type SetDotyposReservationStatusIfInput<E> = {
  readonly reservationId: DotyposReservationId;
  readonly status: "CANCELLED" | "CONFIRMED";
  /** Judges the reservation as just read. A failure leaves it as it is. */
  readonly check: (reservation: DotyposReservation) => Effect.Effect<void, E>;
};

export type RestoreDotyposReservationIfInput<E> =
  RestoreDotyposReservationInput & {
    /** Judges the reservation as just read. A failure leaves it as it is. */
    readonly check?: (
      reservation: DotyposReservation
    ) => Effect.Effect<void, E>;
  };

/** Some is a reservation that already has the status; none allows the change. */
export const settleCheckedReservationStatus = <E>(
  reservation: DotyposReservation,
  { check, status }: SetDotyposReservationStatusIfInput<E>
): Effect.Effect<
  Option.Option<DotyposReservation>,
  E | DotyposReservationCancelledError
> => {
  if (reservation.status === "CANCELLED" && status !== "CANCELLED") {
    return Effect.fail(
      new DotyposReservationCancelledError({
        reservationId: reservation.id,
        message: "Dotypos reservation is already cancelled.",
      })
    );
  }
  return check(reservation).pipe(
    Effect.as(
      reservation.status === status ? Option.some(reservation) : Option.none()
    )
  );
};

const reassignReservationCustomerOperation =
  "reassignReservationCustomerIfMatches";

export const normalizeReservationCustomerReassignment = (
  input: ReassignDotyposReservationCustomerInput
): Effect.Effect<ReassignDotyposReservationCustomerInput, DotyposRejected> =>
  Effect.succeed(input).pipe(
    Effect.bind("normalizedId", ({ reservationId }) =>
      normalizeInputIdentifier(
        DotyposReservationIdSchema,
        reservationId,
        "Reservation ID",
        reassignReservationCustomerOperation
      )
    ),
    Effect.bind("sourceCustomerId", ({ expectedCustomerId }) =>
      normalizeInputIdentifier(
        DotyposCustomerIdSchema,
        expectedCustomerId,
        "Expected customer ID",
        reassignReservationCustomerOperation
      )
    ),
    Effect.bind("targetCustomerId", ({ customerId }) =>
      normalizeInputIdentifier(
        DotyposCustomerIdSchema,
        customerId,
        "Customer ID",
        reassignReservationCustomerOperation
      )
    ),
    Effect.map(({ normalizedId, sourceCustomerId, targetCustomerId }) => ({
      reservationId: normalizedId,
      expectedCustomerId: sourceCustomerId,
      customerId: targetCustomerId,
    }))
  );

/** What a customer reassignment must leave as it was. */
const unchangedByReassignment = [
  "_tableId",
  "startDate",
  "endDate",
  "seats",
  "note",
] as const;

/** Some is a completed replay; none allows reassignment from the expected holder. */
export const verifyReservationCustomerReassignment = (
  reservation: DotyposReservation,
  input: ReassignDotyposReservationCustomerInput
): Effect.Effect<Option.Option<DotyposReservation>, DotyposVersionConflict> => {
  const alreadyAssigned = reservation._customerId === input.customerId;
  if (
    reservation.id !== input.reservationId ||
    reservation.status !== "CONFIRMED" ||
    (!alreadyAssigned && reservation._customerId !== input.expectedCustomerId)
  ) {
    return Effect.fail(
      new DotyposVersionConflict({
        operation: reassignReservationCustomerOperation,
        message:
          "The Dotypos reservation is no longer confirmed for the expected customer.",
      })
    );
  }
  return alreadyAssigned ? Effect.succeedSome(reservation) : Effect.succeedNone;
};

/**
 * The status of a reservation restoreCancelledReservation may act on: one
 * that `check` accepts, holds `booking` and is CANCELLED or already CONFIRMED.
 * Any other reservation fails DotyposReservationNotRestorable.
 */
export const restorableReservationStatus = <E>(
  reservation: DotyposReservation,
  booking: DotyposReservationBooking,
  check?: RestoreDotyposReservationIfInput<E>["check"]
): Effect.Effect<
  "CANCELLED" | "CONFIRMED",
  E | DotyposReservationNotRestorable
> =>
  (check?.(reservation) ?? Effect.void).pipe(
    Effect.andThen(() => restorableStatusOf(reservation, booking))
  );

const restorableStatusOf = (
  reservation: DotyposReservation,
  booking: DotyposReservationBooking
): Effect.Effect<
  "CANCELLED" | "CONFIRMED",
  DotyposReservationNotRestorable
> => {
  const changedFields = changedBookingFields(reservation, booking);
  if (changedFields.length > 0) {
    return Effect.fail(
      new DotyposReservationNotRestorable({
        reservationId: reservation.id,
        reason: "booking-changed",
        status: reservation.status,
        changedFields,
        message: "Dotypos reservation no longer holds the expected booking.",
      })
    );
  }
  if (reservation.status === "NEW") {
    return Effect.fail(
      new DotyposReservationNotRestorable({
        reservationId: reservation.id,
        reason: "not-cancelled",
        status: reservation.status,
        changedFields: [],
        message: "Dotypos reservation is not cancelled.",
      })
    );
  }
  return Effect.succeed(reservation.status);
};

/** Decodes an identifier Dotypos returned in the response to `call`. */
const decodeResponseIdentifier = <A, Request extends DotyposRequest>(
  schema: Schema.Decoder<A>,
  value: string,
  label: string,
  call: DotyposCall<Request>
) =>
  Schema.decodeUnknownEffect(schema)(value.trim()).pipe(
    Effect.mapError((cause) =>
      dotyposInvalidResponse(call, { message: `${label} is required`, cause })
    )
  );

const getCustomerLookupLogAnnotations = (options?: FindCustomerOptions) => ({
  lookupFields: options?.lookupFields ?? defaultCustomerLookupFields,
});

const presentCustomerInputFields = (customerData: DotyposCustomerLookupData) =>
  (["firstName", "lastName", "email", "phone"] as const).filter(
    (field) => customerData[field]
  );

const presentCreateCustomerRequestFields = (request: CreateCustomerRequest) =>
  (
    [
      "_cloudId",
      "addressLine1",
      "barcode",
      "companyId",
      "companyName",
      "deleted",
      "display",
      "firstName",
      "flags",
      "headerPrint",
      "hexColor",
      "internalNote",
      "lastName",
      "email",
      "phone",
      "points",
      "tags",
      "vatId",
      "zip",
      "expireDate",
    ] as const satisfies readonly (keyof CreateCustomerRequest)[]
  ).filter((field) => request[field] !== undefined);

const addUniqueCustomer = (
  customers: DotyposCustomer[],
  customer: DotyposCustomer
) => {
  const isDuplicate = customers.find((existing) => existing.id === customer.id);

  if (!isDuplicate) {
    customers.push(customer);
  }
};

const hasAtLeastTwoCustomers = (
  customers: readonly DotyposCustomer[]
): customers is readonly [
  DotyposCustomer,
  DotyposCustomer,
  ...DotyposCustomer[],
] => customers.length >= 2;

/** One provider search for a lookup field, and the test that a candidate is that customer. */
type CustomerLookupSearch = {
  readonly field: CustomerLookupField;
  readonly value: string;
  readonly identifies: (customer: DotyposCustomer) => boolean;
};

/** The searches a lookup runs, email first, for the requested fields it has values for. */
const customerLookupSearches = (
  customerData: DotyposCustomerLookupData,
  lookupFields: readonly CustomerLookupField[]
): CustomerLookupSearch[] => {
  const searches: CustomerLookupSearch[] = [];
  const { email, phone } = customerData;

  if (lookupFields.includes("email") && email) {
    // The provider filter is already case-insensitive; send the address as
    // entered so its collation, not JavaScript case mapping, folds case.
    searches.push({
      field: "email",
      value: email,
      identifies: (customer) => hasCustomerEmail(customer, email),
    });
  }

  if (lookupFields.includes("phone") && phone) {
    searches.push({
      field: "phone",
      value: phone,
      identifies: (customer) => customer.phone === phone,
    });
  }

  return searches;
};

const latestExpiryFirst = Order.flip(
  Order.mapInput(Order.Number, ({ expireDate }: DotyposCustomer) =>
    expireDate == null ? 0 : Date.parse(expireDate)
  )
);

/**
 * Current matches decide the outcome. Without one, the customer that expired
 * last is the match. Deleted ones only tell a deleted customer from none.
 * `matches` keeps every customer that is not deleted, expired ones included.
 */
const customerLookupResult = (
  matchingCustomers: readonly DotyposCustomer[],
  normalizedCustomerData: DotyposCustomerLookupData,
  now: Date
) => {
  const existingCustomers = matchingCustomers.filter(
    (customer) => !customer.deleted
  );
  const currentCustomers = existingCustomers.filter(
    (customer) => customerLifecycle(customer, now) === "active"
  );
  const customer =
    currentCustomers[0] ?? existingCustomers.toSorted(latestExpiryFirst)[0];

  if (customer === undefined) {
    return matchingCustomers.length > 0
      ? {
          _tag: "Deleted" as const,
          matches: matchingCustomers,
          normalizedCustomerData,
        }
      : {
          _tag: "NotFound" as const,
          matches: [],
          normalizedCustomerData,
        };
  }

  if (
    currentCustomers.length > 1 &&
    hasAtLeastTwoCustomers(existingCustomers)
  ) {
    return {
      _tag: "Ambiguous" as const,
      matches: existingCustomers,
      normalizedCustomerData,
    };
  }

  return {
    _tag: "Matched" as const,
    customer,
    isCurrent: currentCustomers.length > 0,
    matches: existingCustomers,
    normalizedCustomerData,
  };
};

const fillableCustomerFields = [
  "email",
  "phone",
  "firstName",
  "lastName",
] as const;

type CustomerFillPatch = {
  -readonly [Field in (typeof fillableCustomerFields)[number]]?: string;
};

/**
 * The looked-up details an existing customer lacks. `needsUpdate` keeps the
 * value of `email-missing || phone-missing || firstName-missing ||
 * lastName-missing`, as the update decision log reports it.
 */
const customerFill = (
  customerData: DotyposCustomerLookupData,
  existingCustomer: DotyposCustomer
) => {
  const patch: CustomerFillPatch = {};
  for (const field of fillableCustomerFields) {
    const value = customerData[field];
    if (value && !existingCustomer[field]) patch[field] = value;
  }

  return {
    needsUpdate: fillableCustomerFields
      .map((field) => customerData[field] && !existingCustomer[field])
      .reduce((needed, fieldNeeded) => needed || fieldNeeded),
    patch: patch satisfies UpdateCustomerRequest,
  };
};

/** The public patch operations, all of which go through one ETag read and If-Match PATCH. */
type PatchCustomerOperation =
  | "patchCustomer"
  | "setCustomerDiscountGroup"
  | "updateCustomerBillingDetails"
  | "updateCustomerDetails"
  | "updateCustomerProfile"
  | "expireCustomer"
  | "reactivateCustomer";

export interface IDotyposService {
  // ---- Reads: DotyposReadFailure only ----
  /** None means Dotypos has no such reservation. A reservation whose linked customer is gone fails DotyposRejected{not-found, request: "customer.get"}. */
  readonly getReservation: (id: DotyposReservationId) => Effect.Effect<
    Option.Option<{
      readonly reservation: DotyposReservation;
      readonly customer: DotyposCustomer;
    }>,
    DotyposReadFailure
  >;
  /** A missing reservation fails DotyposRejected{not-found}. */
  readonly getReservationWithoutCustomer: (
    id: DotyposReservationId
  ) => Effect.Effect<DotyposReservation, DotyposReadFailure>;
  /** A missing reservation fails DotyposRejected{not-found}. */
  readonly getReservationStatus: (
    id: DotyposReservationId
  ) => Effect.Effect<DotyposReservation["status"], DotyposReadFailure>;
  /** None means Dotypos has no such customer. */
  readonly getCustomer: (
    id: DotyposCustomerId
  ) => Effect.Effect<Option.Option<DotyposCustomer>, DotyposReadFailure>;
  /** Missing IDs and records without IDs are omitted. Batches never retry or follow paging. */
  readonly getCustomersByIds: (
    ids: Iterable<DotyposCustomerId>,
    options?: DotyposIdReadOptions
  ) => Effect.Effect<
    ReadonlyMap<DotyposCustomerId, DotyposCustomer>,
    DotyposReadFailure
  >;
  readonly getReservationsByIds: (
    ids: Iterable<DotyposReservationId>,
    options?: DotyposIdReadOptions & ReservationListOptions
  ) => Effect.Effect<
    ReadonlyMap<DotyposReservationId, DotyposReservation>,
    DotyposReadFailure
  >;
  readonly listCustomerChanges: (
    options: CustomerChangesOptions
  ) => Effect.Effect<CustomerChanges, DotyposReadFailure>;
  readonly searchCustomers: (
    rawQuery: string
  ) => Effect.Effect<DotyposCustomer[], DotyposReadFailure>;
  readonly findCustomer: (
    customerData: DotyposCustomerLookupData,
    options?: FindCustomerOptions
  ) => Effect.Effect<FindCustomerResult, DotyposReadFailure>;
  readonly getCustomerDiscountGroup: (input: {
    readonly customerId: DotyposCustomerId;
  }) => Effect.Effect<
    DotyposCustomerDiscountGroup | undefined,
    DotyposReadFailure
  >;
  readonly getDiscountGroups: () => Effect.Effect<
    readonly DotyposDiscountGroup[],
    DotyposReadFailure
  >;
  readonly getTables: () => Effect.Effect<
    readonly DotyposTable[],
    DotyposReadFailure
  >;
  readonly listReservations: (
    options?: ReservationListOptions
  ) => Effect.Effect<readonly DotyposReservation[], DotyposReadFailure>;
  readonly listReservationsPage: (
    options: ReservationListOptions & { readonly page: number }
  ) => Effect.Effect<ReservationPage, DotyposReadFailure>;
  readonly listActiveReservationsPage: (
    interval: DotyposReservationInterval,
    page: number
  ) => Effect.Effect<ReservationPage, DotyposReadFailure>;
  readonly listActiveReservationsOverlapping: (
    interval: DotyposReservationInterval
  ) => Effect.Effect<readonly DotyposReservation[], DotyposReadFailure>;
  readonly getProducts: (options: {
    readonly categoryId?: DotyposCategoryId;
    readonly includeDeleted?: boolean;
  }) => Effect.Effect<readonly DotyposProduct[], DotyposReadFailure>;
  readonly getCategories: () => Effect.Effect<
    DotyposCategory[],
    DotyposReadFailure
  >;

  // ---- Unconditional writes: DotyposWriteFailure ----
  /** Retries only rate limiting and empty responses unless singleAttempt is set. */
  readonly createReservation: (
    input: CreateDotyposReservationInput
  ) => Effect.Effect<DotyposReservation, DotyposWriteFailure>;
  /** Never retried. */
  readonly createCustomer: (
    details: DotyposCustomerDetails,
    provisioningId?: string
  ) => Effect.Effect<DotyposCustomerWriteRecord, DotyposWriteFailure>;
  /**
   * A lookup, then a fill-missing PUT of the current customer, whose failures
   * are swallowed, or a create when none is current. The create retries only
   * rate limiting; after an empty answer the customer is looked up once more.
   * Callers serialize calls for one email, or two could both create.
   */
  readonly findOrCreateCustomer: (
    customerData: DotyposCustomerLookupData,
    options?: FindCustomerOptions
  ) => Effect.Effect<DotyposCustomerWriteRecord, DotyposWriteFailure>;
  /** Never retried. A missing reservation fails DotyposRejected{not-found}. */
  readonly cancelReservation: (
    reservationId: DotyposReservationId
  ) => Effect.Effect<void, DotyposWriteFailure>;

  // ---- Conditional (ETag read, then If-Match PATCH) writes: DotyposConditionalWriteFailure ----
  /** Confirms or cancels the matching booking and note line under its ETag. */
  readonly setReservationStatusIfMatches: (
    input: SetMatchingDotyposReservationStatusInput
  ) => Effect.Effect<DotyposReservation, DotyposConditionalWriteFailure>;
  /**
   * Reads the reservation, lets `check` judge it, and changes its status only
   * while it is still the version `check` accepted. `check` judges a
   * reservation that already has the status too. An already CANCELLED one
   * refuses a confirmation without it.
   */
  readonly setReservationStatusIf: <E>(
    input: SetDotyposReservationStatusIfInput<E>
  ) => Effect.Effect<
    DotyposReservation,
    E | DotyposReservationCancelledError | DotyposConditionalWriteFailure
  >;
  /** Patches only the holder of a CONFIRMED booking the expected customer holds, and verifies it with a separate read. */
  readonly reassignReservationCustomerIfMatches: (
    input: ReassignDotyposReservationCustomerInput
  ) => Effect.Effect<DotyposReservation, DotyposConditionalWriteFailure>;
  readonly updateReservation: (
    input: UpdateDotyposReservationInput
  ) => Effect.Effect<DotyposReservation, DotyposConditionalWriteFailure>;
  /**
   * CONFIRMED already: succeeds without a PATCH. CANCELLED: DotyposReservationCancelledError. A vanished reservation: DotyposRejected{not-found}.
   * A replayed PATCH that meets 412 reruns the read, status match and PATCH once to settle it; a NEW reread under the replayed
   * ETag, or any failure of the rerun, stays DotyposUncertain. A plain 412 on the first PATCH is DotyposVersionConflict.
   */
  readonly confirmReservation: (
    reservationId: DotyposReservationId
  ) => Effect.Effect<
    DotyposReservation,
    DotyposConditionalWriteFailure | DotyposReservationCancelledError
  >;
  /**
   * Revives a cancelled reservation: CANCELLED with the expected booking gets an If-Match PATCH to CONFIRMED (Restored).
   * CONFIRMED with the expected booking succeeds without a PATCH (AlreadyConfirmed), so a retry after a restore that landed
   * is safe. A booking that differs fails DotyposReservationNotRestorable{booking-changed}, a matching NEW reservation
   * DotyposReservationNotRestorable{not-cancelled}, and a vanished reservation DotyposRejected{not-found}. Replays settle
   * as confirmReservation's do: a CONFIRMED reread on the settling rerun is Restored, a CANCELLED one patches under the
   * fresh ETag, and a CANCELLED reread under the replayed ETag stays DotyposUncertain. A refusing reread on the settling
   * rerun stays DotyposUncertain too, since the replayed PATCH may have landed before the change. A plain 412 on the first PATCH is
   * DotyposVersionConflict. `check` judges every read before its booking is compared, and its refusal settles the same way.
   */
  readonly restoreCancelledReservation: <E = never>(
    input: RestoreDotyposReservationIfInput<E>
  ) => Effect.Effect<
    RestoreCancelledReservationResult,
    E | DotyposConditionalWriteFailure | DotyposReservationNotRestorable
  >;
  /** None means the customer does not exist, and nothing was applied. */
  readonly patchCustomer: (
    customerId: DotyposCustomerId,
    payload: UpdateCustomerRequest
  ) => Effect.Effect<
    Option.Option<DotyposCustomer>,
    DotyposConditionalWriteFailure
  >;
  /**
   * The next three patch the customer and fail DotyposRejected{not-found} when it does not exist.
   * Each settles a replayed PATCH that meets 412 by rereading the customer once: a reread with a new ETag that holds
   * the write gets one confirming PATCH under that ETag, which succeeds when it holds the write; any other reread, a
   * failed one, or a failed confirmation stays DotyposUncertain. A plain 412 is DotyposVersionConflict.
   */
  readonly setCustomerDiscountGroup: (
    customerId: DotyposCustomerId,
    discountGroupId: DotyposDiscountGroupId | null
  ) => Effect.Effect<DotyposCustomer, DotyposConditionalWriteFailure>;
  readonly updateCustomerBillingDetails: (
    customerId: DotyposCustomerId,
    details: DotyposCustomerBillingDetails
  ) => Effect.Effect<DotyposCustomer, DotyposConditionalWriteFailure>;
  readonly updateCustomerDetails: (
    customerId: DotyposCustomerId,
    details: DotyposCustomerDetails
  ) => Effect.Effect<DotyposCustomer, DotyposConditionalWriteFailure>;
  /**
   * The next three settle a replayed PATCH that meets 412 like the three above, and none means the customer does not
   * exist and nothing was applied. A genuine 412 is DotyposVersionConflict; refreshing after it is the caller's choice.
   *
   * updateCustomerProfile writes the trimmed profile; it holds when a customer that is not deleted carries every
   * field, the blank-cleared phone included.
   */
  readonly updateCustomerProfile: (
    customerId: DotyposCustomerId,
    profile: DotyposCustomerProfile
  ) => Effect.Effect<
    Option.Option<DotyposCustomer>,
    DotyposConditionalWriteFailure
  >;
  /** Normally sets an expiry a minute in the past. In confirm-expired mode
   * only reassert an existing past expiry, returning other states unchanged. */
  readonly expireCustomer: (
    customerId: DotyposCustomerId,
    policy?: "confirm-expired"
  ) => Effect.Effect<
    Option.Option<DotyposCustomer>,
    DotyposConditionalWriteFailure
  >;
  /** Clears the expiry; holds when the customer is not deleted and has no expiry. */
  readonly reactivateCustomer: (
    customerId: DotyposCustomerId,
    provisioningId?: string
  ) => Effect.Effect<
    Option.Option<DotyposCustomer>,
    DotyposConditionalWriteFailure
  >;
}

const readCreateReceiptId = Schema.decodeUnknownOption(
  Schema.Struct({ id: DotyposReservationIdSchema })
);
const decodeCreatedReservationRecords = Schema.decodeUnknownEffect(
  Schema.Array(ReservationWriteRecord)
);

const makeDotyposService: Effect.Effect<
  IDotyposService,
  never,
  DotyposRuntimeConfig | DotyposGeneratedClient
> = Effect.gen(function* () {
  const config = yield* DotyposRuntimeConfig;
  const { client } = yield* DotyposGeneratedClient;
  const requestPolicy = getDotyposRequestPolicy(config.apiTimeout);

  /**
   * Sends one request attempt and classifies its failure by the request's
   * profile. Each attempt has its own timeout.
   */
  const runDotyposRequest = <A, E, Request extends DotyposRequest>(
    effect: Effect.Effect<A, E>,
    call: DotyposCall<Request>,
    onTimeout = () => dotyposTimeout(call)
  ): Effect.Effect<A, DotyposRequestFailure<Request>> =>
    effect.pipe(
      Effect.mapError((error) =>
        classifyWireFailure(
          toDotyposWireFailure(error, { fromAccessToken: false }),
          call
        )
      ),
      requestPolicy.attempt(onTimeout)
    );

  /** The default creation profile can retry an empty batch response. */
  const firstCreated = <A>(
    items: readonly A[],
    call: DotyposCall
  ): Effect.Effect<A, DotyposUnavailable> => {
    const item = items[0];
    return item
      ? Effect.succeed(item)
      : Effect.fail(
          new DotyposUnavailable({
            ...call,
            reason: "empty-response",
            message: "Dotypos returned an empty array.",
          })
        );
  };

  /** Decodes one provider record, failing as an invalid response. */
  const decodeProviderEntity = <A, Request extends DotyposRequest>(
    schema: Schema.Decoder<A>,
    call: DotyposCall<Request>
  ) =>
    flow(
      Schema.decodeUnknownEffect(schema),
      Effect.mapError((cause) =>
        dotyposInvalidResponse(call, {
          message: "Dotypos returned malformed entity identifiers.",
          cause,
        })
      )
    );

  const decodeProviderEntities = <A, Request extends DotyposRequest>(
    schema: Schema.Decoder<A>,
    values: readonly unknown[],
    call: DotyposCall<Request>
  ) =>
    Effect.forEach(values, (value) =>
      decodeProviderEntity(schema, call)(value)
    );

  const decodeProviderPage = <A, Request extends DotyposRequest>(
    schema: Schema.Decoder<A>,
    page: DotyposPage<unknown>,
    call: DotyposCall<Request>
  ): Effect.Effect<DotyposPage<A>, DotyposRequestFailure<Request>> => {
    if (!Array.isArray(page.data)) {
      return Effect.fail(
        dotyposInvalidResponse(call, {
          message: "Dotypos returned a malformed list response.",
        })
      );
    }

    return decodeProviderEntities(schema, page.data, call).pipe(
      Effect.map((data) => ({ ...page, data }))
    );
  };

  const readReservationRecord = Effect.fn("getReservationWithoutCustomer")(
    function* (id: DotyposReservationId, operation: DotyposOperation) {
      const reservationId = yield* normalizeInputIdentifier(
        DotyposReservationIdSchema,
        id,
        "Reservation ID",
        operation
      );
      const call = { operation, request: "reservation.get" } as const;
      const reservationResult = yield* runDotyposRequest(
        client.getReservation(config.cloudId, reservationId, undefined),
        call
      ).pipe(retryDotyposRequest(call.request));

      return yield* decodeProviderEntity(
        DotyposReservationSchema,
        call
      )(reservationResult);
    },
    (effect, reservationId) =>
      effect.pipe(
        Effect.annotateLogs({
          reservationId,
        })
      )
  );

  const getReservationWithoutCustomer = (id: DotyposReservationId) =>
    readReservationRecord(id, "getReservationWithoutCustomer");

  const readReservation = Effect.fn("getReservation")(
    function* (id: DotyposReservationId) {
      const reservationCall = {
        operation: "getReservation",
        request: "reservation.get",
      } as const;
      const reservation = yield* readReservationRecord(
        id,
        reservationCall.operation
      );

      if (!reservation._customerId) {
        return yield* dotyposInvalidResponse(reservationCall, {
          message: `Reservation ${reservation.id} has no customer ID`,
        });
      }

      const customerId = yield* decodeResponseIdentifier(
        DotyposCustomerIdSchema,
        reservation._customerId,
        "Customer ID",
        reservationCall
      );
      const customer = yield* readCustomer(customerId, "getReservation");

      return { reservation, customer };
    },
    (effect, reservationId) =>
      effect.pipe(
        Effect.annotateLogs({
          reservationId,
        })
      )
  );

  const getReservationStatus = Effect.fn("getReservationStatus")(
    function* (id: DotyposReservationId) {
      const reservationId = yield* normalizeInputIdentifier(
        DotyposReservationIdSchema,
        id,
        "Reservation ID",
        "getReservationStatus"
      );

      const reservation = yield* runDotyposRequest(
        client.getReservation(config.cloudId, reservationId, undefined),
        { operation: "getReservationStatus", request: "reservation.status" }
      ).pipe(retryDotyposRequest("reservation.status"));

      return reservation.status;
    },
    (effect, reservationId) =>
      effect.pipe(Effect.annotateLogs({ reservationId }))
  );

  const createReservation = Effect.fn("createReservation")(
    function* (input: CreateDotyposReservationInput) {
      yield* Effect.annotateLogsScoped({ input });
      yield* Effect.logInfo("Dotypos reservation request build started");

      const { customerId, tableId } = yield* normalizeReservationBooking(
        input,
        "createReservation"
      );

      const note = input.note?.trim();
      const request: CreateReservationRequest = {
        _branchId: config.branchId,
        _cloudId: config.cloudId,
        _customerId: customerId,
        _tableId: tableId,
        startDate: input.startDate.getTime(),
        endDate: input.endDate.getTime(),
        seats: input.seats,
        status: input.status,
        flags: 0,
        ...(note && { note }),
        ...(config.employeeId && { _employeeId: config.employeeId }),
      };

      yield* Effect.annotateLogsScoped({ requestBody: request });
      yield* Effect.logInfo("Dotypos reservation API call started");

      const call = {
        operation: "createReservation",
        request: "reservation.create",
      } as const;
      const incompleteCreation = (
        createdReservationIds?: readonly DotyposReservationId[]
      ) =>
        new DotyposUncertain({
          ...call,
          reason: "invalid-response",
          message:
            "Dotypos did not provide a usable reservation after creation.",
          ...(createdReservationIds && { createdReservationIds }),
        });
      const dispatch = { waitingForToken: false, expiredBeforeDispatch: false };
      // An empty answer may hide a stored reservation, so no later failure of
      // this call proves that nothing was created.
      let answeredEmpty = false;
      const post = client.createReservation(config.cloudId, {
        payload: [request],
      });
      const reservationResult = yield* runDotyposRequest(
        input.singleAttempt
          ? post.pipe(Effect.provideService(DotyposRequestDispatch, dispatch))
          : post,
        call,
        () => {
          if (!dispatch.waitingForToken) return dotyposTimeout(call);
          dispatch.expiredBeforeDispatch = true;
          return new DotyposUnavailable({
            ...call,
            reason: "timeout",
            message: "Dotypos access token request timed out.",
          });
        }
      ).pipe(
        Effect.flatMap((reservations) => {
          if (input.singleAttempt && reservations.length > 1) {
            const decoded = reservations.map((receipt) =>
              readCreateReceiptId(receipt)
            );
            const ids = [
              ...new Set(
                decoded.flatMap((receipt) =>
                  Option.isSome(receipt) ? [receipt.value.id] : []
                )
              ),
            ];
            if (ids.length > 1 || decoded.some(Option.isNone)) {
              return Effect.fail(incompleteCreation(ids));
            }
          }
          return decodeCreatedReservationRecords(reservations).pipe(
            Effect.mapError(() =>
              dotyposInvalidResponse(call, {
                message: "Dotypos returned malformed reservation records.",
              })
            ),
            Effect.flatMap((records) =>
              firstCreated(records, call).pipe(
                Effect.mapError((error) => {
                  answeredEmpty = true;
                  return input.singleAttempt ? incompleteCreation() : error;
                })
              )
            )
          );
        }),
        Effect.withSpan("dotyposService.createReservation"),
        input.singleAttempt ? identity : retryDotyposRequest(call.request),
        Effect.mapError((error) =>
          answeredEmpty && error._tag !== "DotyposUncertain"
            ? incompleteCreation()
            : error
        ),
        Effect.tapError((error) =>
          Effect.logError("Dotypos reservation creation failed", {
            error,
          })
        )
      );

      const reservation = yield* decodeResponseIdentifier(
        DotyposReservationIdSchema,
        reservationResult.id ?? "",
        "Reservation ID",
        call
      ).pipe(
        Effect.flatMap((id) =>
          decodeProviderEntity(
            DotyposReservationSchema,
            call
          )({ ...reservationResult, id })
        ),
        Effect.mapError((error) =>
          input.singleAttempt ? incompleteCreation() : error
        )
      );

      yield* Effect.annotateLogsScoped({ reservation });
      yield* Effect.logInfo("Dotypos reservation created successfully");

      return reservation;
    },
    (effect, input) =>
      effect.pipe(
        Effect.annotateLogs({
          customerId: input.customerId,
          tableId: input.tableId,
          status: input.status,
          seats: input.seats,
        }),
        Effect.scoped
      )
  );

  const cancelReservation = Effect.fn("cancelReservation")(
    function* (reservationId: DotyposReservationId) {
      yield* Effect.annotateLogsScoped({ reservationId });
      const id = yield* normalizeInputIdentifier(
        DotyposReservationIdSchema,
        reservationId,
        "Reservation ID",
        "cancelReservation"
      );

      yield* Effect.logInfo("Dotypos reservation cancellation started");

      const call = {
        operation: "cancelReservation",
        request: "reservation.delete",
      } as const;
      yield* runDotyposRequest(
        client.cancelReservation(config.cloudId, id, undefined),
        call
      ).pipe(
        retryDotyposRequest(call.request),
        Effect.withSpan("dotyposService.cancelReservation"),
        Effect.tapError((error) =>
          Effect.logError("Dotypos reservation cancellation failed", {
            error,
          })
        )
      );

      yield* Effect.logInfo("Dotypos reservation cancellation succeeded");
    },
    (effect, reservationId) =>
      effect.pipe(Effect.annotateLogs({ reservationId }), Effect.scoped)
  );

  const readReservationWithEtag = Effect.fn(
    "DotyposService.readReservationWithEtag"
  )((reservationId: DotyposReservationId, operation: DotyposOperation) => {
    const call = { operation, request: "reservation.version" } as const;
    return runDotyposRequest(
      client.getReservation(config.cloudId, reservationId, {
        config: { includeResponse: true },
      }),
      call
    ).pipe(
      retryDotyposRequest(call.request),
      Effect.flatMap(([reservation, response]) => {
        const etag = response.headers.etag ?? response.headers.ETag;
        return decodeProviderEntity(
          DotyposReservationSchema,
          call
        )(reservation).pipe(
          Effect.map((decoded) => ({ etag, reservation: decoded }))
        );
      })
    );
  });

  const readReservationVersion = (
    reservationId: DotyposReservationId,
    operation: DotyposOperation
  ) =>
    readReservationWithEtag(reservationId, operation).pipe(
      Effect.filterOrFail(
        (current): current is ReservationWithEtag & { readonly etag: string } =>
          Boolean(current.etag),
        () =>
          dotyposInvalidResponse(
            { operation, request: "reservation.version" },
            { message: "Reservation ETag header was missing." }
          )
      )
    );

  const patchReservationVersion = Effect.fn(
    "DotyposService.patchReservationVersion"
  )(
    (input: {
      readonly reservationId: DotyposReservationId;
      readonly etag: string;
      readonly payload: UpdateReservationRequest;
      readonly operation:
        | "setReservationStatusIfMatches"
        | "setReservationStatusIf"
        | "reassignReservationCustomerIfMatches"
        | "confirmReservation"
        | "restoreCancelledReservation"
        | "updateReservation";
    }) => {
      const call = {
        operation: input.operation,
        request:
          input.operation === reassignReservationCustomerOperation
            ? "reservation.reassignCustomer"
            : "reservation.patch",
      } as const;
      return runDotyposRequest(
        client.patchReservation(config.cloudId, input.reservationId, {
          params: { "If-Match": input.etag },
          payload: input.payload,
          config: { includeResponse: true },
        }),
        call
      ).pipe(
        retryDotyposRequest(call.request),
        Effect.flatMap(([reservation, response]) =>
          decodeProviderEntity(
            DotyposReservationSchema,
            call
          )({ ...reservation, id: reservation.id ?? input.reservationId }).pipe(
            Effect.map((decoded) => ({
              etag: response.headers.etag ?? response.headers.ETag,
              reservation: decoded,
            }))
          )
        )
      );
    }
  );

  /**
   * Changes a reservation's status with one ETag read and an If-Match
   * PATCH. `settle` judges the read reservation: it returns the result, fails,
   * or asks for the PATCH with none. On the settling rerun it also gets the
   * uncertainty of the replayed PATCH, which may have landed.
   *
   * The If-Match ETag makes `settle`'s check and the PATCH one atomic
   * transition: a change after the read fails the PATCH instead of being
   * overwritten. A replayed PATCH that meets 412 has probably already landed:
   * the replay carries the ETag the landed PATCH replaced. Rerun the read,
   * `settle` and PATCH once to settle it. A reread that still carries the
   * replayed ETag can't postdate the version that rejected the replay, so
   * when `settle` still asks for the PATCH it stays uncertain without
   * another one. Any failure of the rerun stays uncertain. A plain 412 stays
   * a version conflict and is not rerun.
   */
  const transitionReservationVersion = <A, E>(input: {
    readonly reservationId: DotyposReservationId;
    readonly operation:
      | "setReservationStatusIfMatches"
      | "setReservationStatusIf"
      | "confirmReservation"
      | "restoreCancelledReservation";
    readonly status: "CANCELLED" | "CONFIRMED";
    readonly requireStrongEtag?: boolean;
    readonly settle: (
      reservation: DotyposReservation,
      replayed: Option.Option<DotyposUncertain>
    ) => Effect.Effect<Option.Option<A>, E>;
    readonly patched: (reservation: DotyposReservation) => A;
  }): Effect.Effect<A, E | DotyposConditionalWriteFailure> =>
    Effect.gen(function* () {
      // The replay conflict, and the ETag its PATCH replayed, that make the
      // next attempt a settling rerun.
      const unsettled = yield* Ref.make(
        Option.none<{
          readonly uncertain: DotyposUncertain;
          readonly replayedEtag: string;
        }>()
      );

      const attempt = Effect.gen(function* () {
        const earlier = yield* Ref.get(unsettled);
        const stayUncertain = (failure: DotyposConditionalWriteFailure) =>
          keepUncertainty(
            failure,
            Option.map(earlier, ({ uncertain }) => uncertain)
          );

        const current = yield* readReservationVersion(
          input.reservationId,
          input.operation
        ).pipe(Effect.mapError(stayUncertain));
        const settled = yield* input.settle(
          current.reservation,
          Option.map(earlier, ({ uncertain }) => uncertain)
        );
        if (Option.isSome(settled)) return settled.value;
        if (input.requireStrongEtag && !isStrongEtag(current.etag)) {
          return yield* stayUncertain(
            dotyposInvalidResponse(
              { operation: input.operation, request: "reservation.version" },
              { message: "The reservation write requires a strong ETag." }
            )
          );
        }
        if (
          Option.isSome(earlier) &&
          earlier.value.replayedEtag === current.etag
        ) {
          return yield* earlier.value.uncertain;
        }

        return yield* patchReservationVersion({
          reservationId: input.reservationId,
          etag: current.etag,
          payload: { status: input.status },
          operation: input.operation,
        }).pipe(
          Effect.map(({ reservation }) => input.patched(reservation)),
          Effect.mapError(stayUncertain),
          Effect.tapError((failure) =>
            Option.isNone(earlier) &&
            isReplayConflict("reservation.patch")(failure)
              ? Ref.set(
                  unsettled,
                  Option.some({
                    uncertain: failure,
                    replayedEtag: current.etag,
                  })
                ).pipe(
                  Effect.andThen(
                    Effect.logWarning(
                      "Dotypos reservation status replay conflicted; rereading to settle it"
                    )
                  )
                )
              : Effect.void
          )
        );
      });

      return yield* attempt.pipe(
        Effect.retry({
          schedule: Schedule.recurs(1),
          while: isReplayConflict("reservation.patch"),
        })
      );
    });

  const confirmReservation = Effect.fn("confirmReservation")(
    function* (reservationId: DotyposReservationId) {
      const id = yield* normalizeInputIdentifier(
        DotyposReservationIdSchema,
        reservationId,
        "Reservation ID",
        "confirmReservation"
      );

      yield* Effect.logInfo("Dotypos reservation confirmation patch started");

      // CONFIRMED means a replay landed, CANCELLED keeps the cancellation, so
      // a cancelled hold is never revived, and NEW patches.
      const reservation = yield* transitionReservationVersion({
        reservationId: id,
        operation: "confirmReservation",
        status: "CONFIRMED",
        settle: (current) =>
          Match.value(current.status).pipe(
            Match.when("CANCELLED", () =>
              Effect.fail(
                new DotyposReservationCancelledError({
                  reservationId: id,
                  message: "Dotypos reservation is already cancelled.",
                })
              )
            ),
            Match.when("CONFIRMED", () => Effect.succeed(Option.some(current))),
            Match.when("NEW", () =>
              Effect.succeed(Option.none<DotyposReservation>())
            ),
            Match.exhaustive
          ),
        patched: (patched) => patched,
      }).pipe(
        Effect.tapError((error) =>
          Effect.logError("Dotypos reservation confirmation failed", {
            error,
          })
        )
      );

      yield* Effect.logInfo("Dotypos reservation confirmation succeeded");

      return reservation;
    },
    (effect, reservationId) =>
      effect.pipe(Effect.annotateLogs({ reservationId }))
  );

  const restoreCancelledReservation = <E = never>(
    input: RestoreDotyposReservationIfInput<E>
  ): Effect.Effect<
    RestoreCancelledReservationResult,
    E | DotyposConditionalWriteFailure | DotyposReservationNotRestorable
  > =>
    Effect.gen(function* () {
      const id = yield* normalizeInputIdentifier(
        DotyposReservationIdSchema,
        input.reservationId,
        "Reservation ID",
        "restoreCancelledReservation"
      );
      const expectedBooking = yield* normalizeReservationBooking(
        input.expectedBooking,
        "restoreCancelledReservation"
      );

      yield* Effect.logInfo("Dotypos reservation restore started");

      // Only the expected booking is revived. CANCELLED patches. CONFIRMED is
      // an earlier restore, or, on the settling rerun, the replayed PATCH that
      // landed. NEW was never cancelled or was reopened outside Workspace.
      const restored = yield* transitionReservationVersion({
        reservationId: id,
        operation: "restoreCancelledReservation",
        status: "CONFIRMED",
        settle: (current, replayed) =>
          restorableReservationStatus(
            current,
            expectedBooking,
            input.check
          ).pipe(
            // A refusal on the settling rerun can't show that nothing was
            // applied: the replayed PATCH may have landed before the change.
            Effect.mapError((refusal) =>
              Option.getOrElse(
                replayed,
                (): E | DotyposReservationNotRestorable | DotyposUncertain =>
                  refusal
              )
            ),
            Effect.map((status) =>
              status === "CANCELLED"
                ? Option.none()
                : Option.some(
                    Option.isSome(replayed)
                      ? RestoreCancelledReservationResult.Restored({
                          reservation: current,
                        })
                      : RestoreCancelledReservationResult.AlreadyConfirmed({
                          reservation: current,
                        })
                  )
            )
          ),
        patched: (reservation) =>
          RestoreCancelledReservationResult.Restored({ reservation }),
      }).pipe(
        Effect.tapError((error) =>
          Effect.logError("Dotypos reservation restore failed", { error })
        )
      );

      yield* Effect.logInfo("Dotypos reservation restore succeeded", {
        outcome: restored._tag,
      });

      return restored;
    }).pipe(
      Effect.withSpan("DotyposService.restoreCancelledReservation"),
      Effect.annotateLogs({ reservationId: input.reservationId })
    );

  const setReservationStatusIfMatches = Effect.fn(
    "DotyposService.setReservationStatusIfMatches"
  )(
    function* (input: SetMatchingDotyposReservationStatusInput) {
      const operation = "setReservationStatusIfMatches";
      const id = yield* normalizeInputIdentifier(
        DotyposReservationIdSchema,
        input.reservationId,
        "Reservation ID",
        operation
      );
      const booking = yield* normalizeReservationBooking(
        input.expectedBooking,
        operation
      );
      const updated = yield* transitionReservationVersion({
        reservationId: id,
        operation,
        status: input.status,
        requireStrongEtag: input.expectedCurrentStatus !== undefined,
        settle: (record, replayed) =>
          verifyReservationStatusTransition(record, booking, {
            ...input,
            reservationId: id,
          }).pipe(
            Effect.mapError((conflict) =>
              Option.getOrElse(
                replayed,
                (): DotyposConditionalWriteFailure => conflict
              )
            )
          ),
        patched: identity,
      });
      if (updated.id !== id || updated.status !== input.status) {
        return yield* new DotyposUncertain({
          operation,
          request: "reservation.patch",
          reason: "invalid-response",
          message: "Dotypos did not confirm the reservation status change.",
        });
      }
      return updated;
    },
    (effect, input) =>
      effect.pipe(Effect.annotateLogs({ reservationId: input.reservationId }))
  );

  const setReservationStatusIf = <E>(
    input: SetDotyposReservationStatusIfInput<E>
  ): Effect.Effect<
    DotyposReservation,
    E | DotyposReservationCancelledError | DotyposConditionalWriteFailure
  > =>
    Effect.gen(function* () {
      const operation = "setReservationStatusIf";
      const id = yield* normalizeInputIdentifier(
        DotyposReservationIdSchema,
        input.reservationId,
        "Reservation ID",
        operation
      );
      const updated = yield* transitionReservationVersion({
        reservationId: id,
        operation,
        status: input.status,
        settle: (record, replayed) =>
          settleCheckedReservationStatus(record, input).pipe(
            Effect.mapError((refusal) =>
              Option.getOrElse(
                replayed,
                ():
                  | E
                  | DotyposReservationCancelledError
                  | DotyposConditionalWriteFailure => refusal
              )
            )
          ),
        patched: identity,
      });
      if (updated.id !== id || updated.status !== input.status) {
        return yield* new DotyposUncertain({
          operation,
          request: "reservation.patch",
          reason: "invalid-response",
          message: "Dotypos did not confirm the reservation status change.",
        });
      }
      return updated;
    }).pipe(
      Effect.withSpan("DotyposService.setReservationStatusIf"),
      Effect.annotateLogs({ reservationId: input.reservationId })
    );

  const reassignReservationCustomerIfMatches = Effect.fn(
    "DotyposService.reassignReservationCustomerIfMatches"
  )((input: ReassignDotyposReservationCustomerInput) =>
    normalizeReservationCustomerReassignment(input).pipe(
      Effect.bind("current", ({ reservationId }) =>
        readReservationWithEtag(
          reservationId,
          reassignReservationCustomerOperation
        )
      ),
      Effect.bind("alreadyAssigned", ({ current, ...reassignment }) =>
        verifyReservationCustomerReassignment(current.reservation, reassignment)
      ),
      Effect.flatMap(({ alreadyAssigned, current, ...reassignment }) =>
        Option.match(alreadyAssigned, {
          onSome: Effect.succeed,
          onNone: () =>
            reassignReservationCustomer({ ...reassignment, current }),
        })
      )
    )
  );

  const reassignReservationCustomer = ({
    current,
    reservationId,
    customerId,
  }: ReassignDotyposReservationCustomerInput & {
    readonly current: ReservationWithEtag;
  }): Effect.Effect<DotyposReservation, DotyposConditionalWriteFailure> => {
    const originalEtag = current.etag;
    if (!isStrongEtag(originalEtag)) {
      return Effect.fail(
        dotyposInvalidResponse(
          {
            operation: reassignReservationCustomerOperation,
            request: "reservation.version",
          },
          { message: "Reservation ETag header was missing or unusable." }
        )
      );
    }
    const unverified = new DotyposUncertain({
      operation: reassignReservationCustomerOperation,
      request: "reservation.reassignCustomer",
      reason: "invalid-response",
      message: "Dotypos did not verify the reservation customer reassignment.",
    });

    // Verify the acknowledged version independently. A lost or unreadable
    // receipt stays uncertain: a lagging GET could show an older target version.
    return patchReservationVersion({
      reservationId,
      etag: originalEtag,
      payload: { _customerId: customerId },
      operation: reassignReservationCustomerOperation,
    }).pipe(
      Effect.filterOrFail(
        ({ reservation }) => reservation.id === reservationId,
        () => unverified
      ),
      Effect.flatMap(({ etag: patchedEtag }) =>
        readReservationWithEtag(
          reservationId,
          reassignReservationCustomerOperation
        ).pipe(
          Effect.mapError(() => unverified),
          Effect.filterOrFail(
            ({ etag, reservation }) =>
              isStrongEtag(etag) &&
              etag !== originalEtag &&
              etag === patchedEtag &&
              reservation.status === "CONFIRMED" &&
              reservation.id === reservationId &&
              reservation._customerId === customerId &&
              unchangedByReassignment.every(
                (field) => reservation[field] === current.reservation[field]
              ),
            () => unverified
          ),
          Effect.map(({ reservation }) => reservation)
        )
      )
    );
  };

  const updateReservation = Effect.fn("DotyposService.updateReservation")(
    function* (input: UpdateDotyposReservationInput) {
      const reservationId = yield* normalizeInputIdentifier(
        DotyposReservationIdSchema,
        input.reservationId,
        "Reservation ID",
        "updateReservation"
      );
      const note = input.note?.trim();
      if (input.note !== undefined && !note) {
        return yield* dotyposInvalidRequest(
          "updateReservation",
          "Reservation note is required"
        );
      }
      const endDateMs =
        input.endDate === undefined ? undefined : input.endDate.getTime();
      if (endDateMs !== undefined && !Number.isFinite(endDateMs)) {
        return yield* dotyposInvalidRequest(
          "updateReservation",
          "Reservation endDate must be a valid Date"
        );
      }
      if (note === undefined && endDateMs === undefined) {
        return yield* dotyposInvalidRequest(
          "updateReservation",
          "Reservation update requires at least one field"
        );
      }

      const payload = {
        ...(note !== undefined && { note }),
        ...(endDateMs !== undefined && { endDate: endDateMs }),
      };

      yield* Effect.logInfo("Dotypos reservation update started");

      const reservation = yield* readReservationVersion(
        reservationId,
        "updateReservation"
      ).pipe(
        Effect.flatMap((current) =>
          patchReservationVersion({
            reservationId,
            etag: current.etag,
            payload,
            operation: "updateReservation",
          })
        ),
        Effect.map(({ reservation }) => reservation),
        Effect.tapError((error) =>
          Effect.logError("Dotypos reservation update failed", { error })
        )
      );

      yield* Effect.logInfo("Dotypos reservation update succeeded");

      return reservation;
    },
    (effect, input) =>
      effect.pipe(
        Effect.annotateLogs({ reservationId: input.reservationId }),
        Effect.scoped
      )
  );

  const readCustomer = Effect.fn("getCustomer")(
    function* (id: DotyposCustomerId, operation: DotyposOperation) {
      const call = { operation, request: "customer.get" } as const;
      const customer = yield* runDotyposRequest(
        client.getCustomer(config.cloudId, id, undefined),
        call
      ).pipe(retryDotyposRequest(call.request));
      return yield* decodeProviderEntity(DotyposCustomerSchema, call)(customer);
    },
    (effect, customerId) =>
      effect.pipe(
        Effect.annotateLogs({
          customerId,
        })
      )
  );

  /** A missing linked customer still fails the reservation read. */
  const getReservation = (id: DotyposReservationId) =>
    readReservation(id).pipe(noneWhenNotFound("reservation.get"));

  const getCustomer = (id: DotyposCustomerId) =>
    readCustomer(id, "getCustomer").pipe(noneWhenNotFound("customer.get"));

  const getCustomersByIds = Effect.fn("getCustomersByIds")(
    (ids: Iterable<DotyposCustomerId>, options?: DotyposIdReadOptions) =>
      readByIds(
        ids,
        "getCustomersByIds",
        (batch) => {
          const call = {
            operation: "getCustomersByIds",
            request: "customers.page",
          } as const;
          return runDotyposRequest(
            client.getCustomers(config.cloudId, {
              params: {
                filter: `id|in|${batch.join(",")};deleted|in|0,1`,
                limit: dotyposMaximumPageSize,
                page: 1,
              },
            }),
            call
          ).pipe(
            emptyFirstPageWhenNotFound(1),
            Effect.flatMap((result) =>
              decodeProviderPage(DotyposCustomerSchema, result, call)
            ),
            Effect.flatMap((page) => singleIdPage(page, call))
          );
        },
        options
      )
  );

  const getReservationsByIds = Effect.fn("getReservationsByIds")(
    (
      ids: Iterable<DotyposReservationId>,
      options: DotyposIdReadOptions & ReservationListOptions = {}
    ) =>
      readByIds(
        ids,
        "getReservationsByIds",
        (batch) => {
          const call = {
            operation: "getReservationsByIds",
            request: "reservations.page",
          } as const;
          return reservationListQuery(options, call.operation).pipe(
            Effect.flatMap((query) =>
              readReservationPage({
                query: {
                  ...query,
                  filter: [`id|in|${batch.join(",")}`, query.filter]
                    .filter(Boolean)
                    .join(";"),
                },
                page: 1,
                call,
              })
            ),
            Effect.flatMap((page) => singleIdPage(page, call))
          );
        },
        options
      )
  );

  /**
   * Reads the first page of customer changes for an incremental export; the
   * caller moves through the changes by narrowing the selection, never by
   * page number. It sends exactly one list request and never retries it, so
   * every call costs one request against the Dotypos rate limit and the
   * caller decides when to try again.
   */
  const listCustomerChanges = (options: CustomerChangesOptions) =>
    Effect.succeed(options).pipe(
      Effect.let("query", ({ selection }) => customerVersionQuery(selection)),
      Effect.bind("result", readCustomerChangePage),
      Effect.bind("nextPage", ({ result }) =>
        getNextDotyposPageNumber({
          currentPage: 1,
          nextPage: result.nextPage,
          call: customerChangesCall,
        })
      ),
      Effect.map(
        ({ result, nextPage }): CustomerChanges => ({
          customers: result.data ?? [],
          hasMore: nextPage !== undefined,
        })
      ),
      Effect.withSpan("listCustomerChanges")
    );

  const customerChangesCall = {
    operation: "listCustomerChanges",
    request: "customers.changes",
  } as const;

  const readCustomerChangePage = (input: {
    readonly query: ReturnType<typeof customerVersionQuery>;
  }) =>
    runDotyposRequest(
      client.getCustomers(config.cloudId, {
        params: {
          filter: ["deleted|in|0,1", ...input.query.filters].join(";"),
          sort: input.query.sort,
          limit: dotyposMaximumPageSize,
          page: 1,
        },
      }),
      customerChangesCall
    ).pipe(
      emptyFirstPageWhenNotFound(1),
      Effect.flatMap((result) =>
        decodeProviderPage(DotyposCustomerSchema, result, customerChangesCall)
      ),
      retryDotyposRequest(customerChangesCall.request)
    );

  const searchCustomers = Effect.fn("searchCustomers")(function* (
    rawQuery: string
  ) {
    const query = rawQuery.trim();
    if (query.length < 2 || query.length > 100 || /[|;]/.test(query)) {
      return yield* dotyposInvalidRequest(
        "searchCustomers",
        "Customer search query is invalid"
      );
    }
    const call = {
      operation: "searchCustomers",
      request: "customers.search",
    } as const;

    const matches = yield* Effect.all(
      (["firstName", "lastName", "companyName", "email"] as const).map(
        (field) =>
          loadAllDotyposPages({
            loadPage: (page) =>
              runDotyposRequest(
                client.getCustomers(config.cloudId, {
                  params: {
                    filter: `${field}|like|${query}`,
                    limit: 100,
                    page,
                  },
                }),
                call
              ).pipe(
                emptyFirstPageWhenNotFound(page),
                Effect.flatMap((result) =>
                  decodeProviderPage(DotyposCustomerSchema, result, call)
                )
              ),
            call,
          }).pipe(retryDotyposRequest(call.request))
      ),
      { concurrency: 4 }
    );
    const customers: DotyposCustomer[] = [];
    for (const match of matches.flat()) addUniqueCustomer(customers, match);
    return customers;
  });

  const lookupCustomer = Effect.fn("lookupCustomer")(
    function* (
      customerData: DotyposCustomerLookupData,
      options: FindCustomerOptions | undefined,
      operation: "findCustomer" | "findOrCreateCustomer"
    ) {
      const normalizedCustomerData = normalizeCustomerLookupData(customerData);
      const call = { operation, request: "customers.lookup" } as const;

      const searchByField = Effect.fnUntraced(function* (
        fieldName: "email" | "phone",
        value: string
      ) {
        const valueSanitized = value.replace("|", encodeURIComponent("|"));
        const filter = [
          `${fieldName}|like|${valueSanitized}`,
          "deleted|in|0,1",
        ].join(";");

        return yield* loadAllDotyposPages({
          loadPage: (page) =>
            runDotyposRequest(
              client.getCustomers(config.cloudId, {
                params: { limit: 100, page, filter },
              }),
              call
            ).pipe(
              emptyFirstPageWhenNotFound(page),
              Effect.flatMap((result) =>
                decodeProviderPage(DotyposCustomerSchema, result, call)
              )
            ),
          call,
        }).pipe(retryDotyposRequest(call.request));
      });

      const matchingCustomers: DotyposCustomer[] = [];
      const searches = customerLookupSearches(
        normalizedCustomerData,
        options?.lookupFields ?? defaultCustomerLookupFields
      );

      for (const { field, value, identifies } of searches) {
        const candidates = yield* searchByField(field, value);
        for (const customer of candidates) {
          if (identifies(customer)) {
            addUniqueCustomer(matchingCustomers, customer);
          }
        }
      }

      return customerLookupResult(
        matchingCustomers,
        normalizedCustomerData,
        yield* DateTime.nowAsDate
      );
    },
    (effect, _input, options) =>
      effect.pipe(Effect.annotateLogs(getCustomerLookupLogAnnotations(options)))
  );

  const findCustomer = Effect.fn("findCustomer")(
    function* (
      customerData: DotyposCustomerLookupData,
      options?: FindCustomerOptions
    ) {
      const { normalizedCustomerData: _, ...result } = yield* lookupCustomer(
        customerData,
        options,
        "findCustomer"
      );

      return Match.value(result).pipe(
        Match.tag("Matched", (matched) =>
          FindCustomerResult.Matched({
            customer: matched.customer,
            matches: matched.matches,
          })
        ),
        Match.tag("Ambiguous", (ambiguous) =>
          FindCustomerResult.Ambiguous({ matches: ambiguous.matches })
        ),
        Match.tag("Deleted", (deleted) =>
          FindCustomerResult.Deleted({ matches: deleted.matches })
        ),
        Match.tag("NotFound", () =>
          FindCustomerResult.NotFound({ matches: [] })
        ),
        Match.exhaustive
      );
    },
    (effect, _input, options) =>
      effect.pipe(Effect.annotateLogs(getCustomerLookupLogAnnotations(options)))
  );

  const createCustomer = Effect.fn("DotyposService.createCustomer")(
    function* (details: DotyposCustomerDetails, provisioningId?: string) {
      if (
        provisioningId !== undefined &&
        !isCustomerProvisioningId(provisioningId)
      ) {
        return yield* dotyposInvalidRequest(
          "createCustomer",
          "Customer provisioning ID must be a UUID"
        );
      }

      const email = details.email.trim();
      if (!email) {
        return yield* dotyposInvalidRequest(
          "createCustomer",
          "Customer email is required"
        );
      }

      const request: CreateCustomerRequest = {
        _cloudId: config.cloudId,
        addressLine1: details.addressLine1.trim(),
        addressLine2: details.addressLine2.trim() || null,
        barcode: "",
        city: details.city.trim() || null,
        companyId: details.companyId.trim(),
        companyName: details.companyName.trim(),
        country: details.country.trim() || null,
        deleted: false,
        display: true,
        email,
        expireDate: null,
        firstName: details.firstName.trim(),
        flags: "0",
        headerPrint: "",
        hexColor: "#000000",
        internalNote:
          provisioningId === undefined
            ? ""
            : appendCustomerProvisioningMarker("", provisioningId),
        lastName: details.lastName.trim(),
        // Dotypos requires a phone on creation; a new customer has no stored
        // phone to preserve, so an absent phone stays blank.
        phone: details.phone ?? "",
        points: "0",
        tags: [],
        vatId: details.vatId.trim(),
        zip: details.zip.trim(),
      };

      const call = {
        operation: "createCustomer",
        request: "customer.create",
      } as const;
      const result = yield* runDotyposRequest(
        client.createCustomers(config.cloudId, { payload: [request] }),
        call
      ).pipe(
        Effect.flatMap((customers) => firstCreated(customers, call)),
        retryDotyposRequest(call.request)
      );

      return yield* decodeProviderEntity(
        DotyposCustomerWriteRecordSchema,
        call
      )(result);
    },
    (effect) => effect.pipe(Effect.scoped)
  );

  /** Fills the details an existing customer lacks; a failed fill keeps the customer as it was. */
  const fillExistingCustomer = Effect.fnUntraced(function* (
    existingCustomer: DotyposCustomer,
    normalizedCustomerData: DotyposCustomerLookupData
  ) {
    const { needsUpdate, patch: updateRequest } = customerFill(
      normalizedCustomerData,
      existingCustomer
    );

    yield* Effect.logDebug("Dotypos customer update-needed decision", {
      needsUpdate,
      customerId: existingCustomer.id,
    });

    if (needsUpdate) {
      const customerId = existingCustomer.id;
      const fillCall = {
        operation: "findOrCreateCustomer",
        request: "customer.fill",
      } as const;
      const updatedCustomer = yield* runDotyposRequest(
        client.updateCustomer(config.cloudId, customerId, {
          payload: updateRequest,
        }),
        fillCall
      ).pipe(
        retryDotyposRequest(fillCall.request),
        Effect.flatMap((customer) =>
          decodeProviderEntity(
            DotyposCustomerSchema,
            fillCall
          )({ ...customer, id: customer.id ?? customerId })
        ),
        Effect.tapError((error) =>
          Effect.logWarning("Dotypos customer update failed", {
            errorTag: error._tag,
            operation: "updateCustomer",
            customerId,
            updatedFields: Object.keys(updateRequest),
          })
        ),
        Effect.orElseSucceed(() => existingCustomer)
      );

      yield* Effect.logDebug("Dotypos existing customer result", {
        customerId: updatedCustomer.id,
      });

      return updatedCustomer;
    }

    yield* Effect.logDebug("Dotypos existing customer result", {
      customerId: existingCustomer.id,
    });

    return existingCustomer;
  });

  /** Creates the customer a lookup found no current match for. */
  const createLookedUpCustomer = Effect.fnUntraced(function* (
    normalizedCustomerData: DotyposCustomerLookupData
  ) {
    if (!normalizedCustomerData.email) {
      return yield* dotyposInvalidRequest(
        "findOrCreateCustomer",
        "Customer email is required"
      );
    }

    if (!normalizedCustomerData.phone) {
      return yield* dotyposInvalidRequest(
        "findOrCreateCustomer",
        "Customer phone is required"
      );
    }

    const createRequest: CreateCustomerRequest = {
      _cloudId: config.cloudId,
      addressLine1: "",
      barcode: "",
      companyId: "",
      companyName: "",
      deleted: false,
      display: true,
      firstName: normalizedCustomerData.firstName,
      flags: "0",
      headerPrint: "",
      hexColor: "#000000",
      internalNote: "",
      lastName: normalizedCustomerData.lastName ?? "",
      email: normalizedCustomerData.email,
      phone: normalizedCustomerData.phone,
      points: "0",
      tags: [],
      vatId: "",
      zip: "",
      expireDate: null,
    };

    const createCustomerRequestFields =
      presentCreateCustomerRequestFields(createRequest);

    yield* Effect.annotateLogsScoped({ createCustomerRequestFields });

    const createCall = {
      operation: "findOrCreateCustomer",
      request: "customer.createAfterLookup",
    } as const;
    const customerResult = yield* runDotyposRequest(
      client.createCustomers(config.cloudId, { payload: [createRequest] }),
      createCall
    ).pipe(
      Effect.flatMap((customers) => firstCreated(customers, createCall)),
      retryDotyposRequest(createCall.request),
      Effect.tapError((error) =>
        Effect.logError("Dotypos customer creation failed", {
          errorTag: error._tag,
          operation: "createCustomer",
          // A failure Dotypos answered with a status keeps its parsed error body as the cause.
          providerError:
            error.httpStatus === undefined ? undefined : error.cause,
          statusCode: error.httpStatus,
          createCustomerRequestFields,
        })
      )
    );

    const customer = yield* decodeProviderEntity(
      DotyposCustomerWriteRecordSchema,
      createCall
    )(customerResult);

    yield* Effect.logInfo("Dotypos customer created", {
      customerId: customer.id,
    });

    return customer;
  });

  const findOrCreateCustomer = Effect.fn("findOrCreateCustomer")(
    function* (
      customerData: DotyposCustomerLookupData,
      options?: FindCustomerOptions
    ) {
      yield* Effect.annotateLogsScoped({
        customerInputFields: presentCustomerInputFields(customerData),
      });
      yield* Effect.logInfo("Dotypos customer lookup started");

      const lookup = yield* lookupCustomer(
        customerData,
        options,
        "findOrCreateCustomer"
      );

      yield* Effect.logDebug("Dotypos customer lookup result", {
        outcome: lookup._tag,
        matchedCustomerIds: lookup.matches.map((customer) => customer.id),
      });

      const normalizedCustomerData = lookup.normalizedCustomerData;
      const existingCustomer = yield* Match.value(lookup).pipe(
        Match.tag("Ambiguous", (ambiguousLookup) =>
          Effect.logError("Ambiguous Dotypos customer lookup", {
            customerIds: ambiguousLookup.matches.map((customer) => customer.id),
            matchCount: ambiguousLookup.matches.length,
          }).pipe(
            Effect.andThen(
              Effect.fail(
                new DotyposRejected({
                  operation: "findOrCreateCustomer",
                  request: "customers.lookup",
                  reason: "ambiguous-match",
                  message: "Dotypos customer lookup matched multiple customers",
                })
              )
            )
          )
        ),
        // An expired customer stays as it is, for its owner to reactivate.
        Match.tag("Matched", ({ customer, isCurrent }) =>
          Effect.succeed(isCurrent ? customer : undefined)
        ),
        Match.tag("NotFound", () => Effect.as(Effect.void, undefined)),
        // Deleted profiles never served active lookups before; keep creating
        // a fresh customer so existing findOrCreate callers stay compatible.
        Match.tag("Deleted", () => Effect.as(Effect.void, undefined)),
        Match.exhaustive
      );

      if (existingCustomer) {
        return yield* fillExistingCustomer(
          existingCustomer,
          normalizedCustomerData
        );
      }

      return yield* createLookedUpCustomer(normalizedCustomerData).pipe(
        Effect.catchIf(
          (failure) =>
            failure._tag === "DotyposUnavailable" &&
            failure.reason === "empty-response",
          (failure) =>
            lookupCustomer(customerData, options, "findOrCreateCustomer").pipe(
              Effect.flatMap((reread) =>
                reread._tag === "Matched" && reread.isCurrent
                  ? Effect.succeed(reread.customer)
                  : Effect.fail(failure)
              )
            )
        )
      );
    },
    (effect, _input, options) =>
      effect.pipe(
        Effect.annotateLogs(getCustomerLookupLogAnnotations(options)),
        Effect.scoped
      )
  );

  const loadCustomerDiscountGroup = Effect.fnUntraced(function* (
    customer: DotyposCustomer,
    operation: "getCustomerDiscountGroup"
  ) {
    const rawDiscountGroupId = customer._discountGroupId?.toString().trim();
    if (!rawDiscountGroupId) return undefined;

    const call = { operation, request: "discountGroup.get" } as const;
    const discountGroupId = yield* decodeResponseIdentifier(
      DotyposDiscountGroupIdSchema,
      rawDiscountGroupId,
      "Discount group ID",
      call
    );

    return yield* runDotyposRequest(
      client.getDiscountGroup(config.cloudId, discountGroupId, undefined),
      call
    ).pipe(
      retryDotyposRequest(call.request),
      Effect.map(
        (discountGroup) =>
          ({
            discountGroupId,
            discountPercent: discountGroup.discountPercent,
          }) satisfies DotyposCustomerDiscountGroup
      )
    );
  });

  const getCustomerDiscountGroup = Effect.fn(
    "DotyposService.getCustomerDiscountGroup"
  )(
    (input: { readonly customerId: DotyposCustomerId }) =>
      Effect.succeed(input).pipe(
        Effect.bind("normalizedCustomerId", ({ customerId }) =>
          normalizeInputIdentifier(
            DotyposCustomerIdSchema,
            customerId,
            "Customer ID",
            "getCustomerDiscountGroup"
          )
        ),
        Effect.bind("customer", ({ normalizedCustomerId }) =>
          readCustomer(normalizedCustomerId, "getCustomerDiscountGroup")
        ),
        Effect.bind("discountGroup", ({ customer }) =>
          loadCustomerDiscountGroup(customer, "getCustomerDiscountGroup")
        ),
        Effect.map(({ discountGroup }) => discountGroup)
      ),
    (effect, input) =>
      effect.pipe(Effect.annotateLogs({ customerId: input.customerId }))
  );

  const discountGroupsCall = {
    operation: "getDiscountGroups",
    request: "discountGroups.list",
  } as const;

  const getDiscountGroups = Effect.fn("DotyposService.getDiscountGroups")(() =>
    loadAllDotyposPages({
      loadPage: (page) =>
        runDotyposRequest(
          client.getDiscountGroups(config.cloudId, {
            params: { limit: 100, page },
          }),
          discountGroupsCall
        ).pipe(
          emptyFirstPageWhenNotFound(page),
          Effect.flatMap((result) =>
            decodeProviderPage(
              DotyposDiscountGroupSchema,
              result,
              discountGroupsCall
            )
          )
        ),
      call: discountGroupsCall,
    }).pipe(retryDotyposRequest(discountGroupsCall.request))
  );

  const readCustomerVersion = (
    customerId: DotyposCustomerId,
    operation: PatchCustomerOperation
  ) => {
    const call = { operation, request: "customer.version" } as const;
    return runDotyposRequest(
      client.getCustomer(config.cloudId, customerId, {
        config: { includeResponse: true },
      }),
      call
    ).pipe(
      retryDotyposRequest(call.request),
      Effect.flatMap(([record, response]) => {
        const etag = response.headers.etag ?? response.headers.ETag;
        return etag
          ? Effect.succeed({ etag, record })
          : Effect.fail(
              dotyposInvalidResponse(call, {
                message: "Customer ETag header was missing.",
              })
            );
      })
    );
  };

  /**
   * Sends an If-Match customer PATCH that the package replays on transient
   * failures, and decodes the patched customer.
   */
  const patchCustomerVersion = (input: {
    readonly customerId: DotyposCustomerId;
    readonly etag: string;
    readonly payload: UpdateCustomerRequest;
    readonly operation: PatchCustomerOperation;
  }) => {
    const call = {
      operation: input.operation,
      request: "customer.patch",
    } as const;
    return runDotyposRequest(
      client.patchCustomer(config.cloudId, input.customerId, {
        params: { "If-Match": input.etag },
        payload: input.payload,
      }),
      call
    ).pipe(
      retryDotyposRequest(call.request),
      Effect.flatMap((customer) =>
        decodeProviderEntity(
          DotyposCustomerSchema,
          call
        )({ ...customer, id: customer.id ?? input.customerId })
      )
    );
  };

  /**
   * Settles a replayed customer PATCH that met 412. It rereads the customer
   * once; a reread that holds the write under a new ETag gets one confirming
   * PATCH of the same payload under the reread's ETag, and a confirmation
   * that holds the write is the result. A differing ETag alone doesn't prove
   * the reread postdates the replay, since nothing shows Dotypos reads are
   * monotonic, so only the conditional PATCH can confirm the write still
   * holds. Every other outcome stays DotyposUncertain without another PATCH:
   * a failed reread, one that still carries the replayed ETag, and one that
   * doesn't hold the write, because a mismatch can't prove a concurrent
   * change won. A failed confirmation stays DotyposUncertain too and is not
   * settled again. Never infer whose write landed from the ETag: same-value
   * PATCHes change it too.
   */
  const settleCustomerReplay = Effect.fn("DotyposService.settleCustomerReplay")(
    function* (input: {
      readonly customerId: DotyposCustomerId;
      readonly payload: UpdateCustomerRequest;
      readonly operation: PatchCustomerOperation;
      readonly holds: (customer: DotyposCustomer) => boolean;
      readonly replayedEtag: string;
      readonly uncertain: DotyposUncertain;
      /** A unique marker in the observed row proves this exact write landed. */
      readonly settleOnObservedHold?: boolean;
    }) {
      yield* Effect.logWarning(
        "Dotypos customer write replay conflicted; rereading to settle it"
      );
      const stayUncertain = (failure: DotyposConditionalWriteFailure) =>
        keepUncertainty(failure, Option.some(input.uncertain));
      const versionCall = {
        operation: input.operation,
        request: "customer.version",
      } as const;
      const reread = yield* readCustomerVersion(
        input.customerId,
        input.operation
      ).pipe(
        Effect.flatMap(({ etag, record }) =>
          decodeProviderEntity(
            DotyposCustomerSchema,
            versionCall
          )(record).pipe(Effect.map((customer) => ({ etag, customer })))
        ),
        Effect.mapError(stayUncertain)
      );
      if (
        input.settleOnObservedHold &&
        reread.customer.id !== input.customerId
      ) {
        return yield* input.uncertain;
      }
      if (!input.holds(reread.customer)) {
        return yield* input.uncertain;
      }
      if (input.settleOnObservedHold) return reread.customer;
      if (reread.etag === input.replayedEtag) return yield* input.uncertain;
      const confirmed = yield* patchCustomerVersion({
        customerId: input.customerId,
        etag: reread.etag,
        payload: input.payload,
        operation: input.operation,
      }).pipe(Effect.mapError(stayUncertain));
      if (!input.holds(confirmed)) return yield* input.uncertain;
      return confirmed;
    }
  );

  /**
   * Reads the customer's ETag, then sends an If-Match PATCH that the package
   * replays on transient failures. A missing customer fails
   * DotyposRejected{not-found}, and nothing was applied.
   *
   * `holds` is the operation's own check that a customer record holds the
   * write. With it, a replayed PATCH that meets 412 is settled by
   * settleCustomerReplay; without it, that failure stays DotyposUncertain.
   * A plain 412 is always DotyposVersionConflict and is never reapplied.
   */
  const updateCustomerVersion = Effect.fn("DotyposService.patchCustomer")(
    function* (
      customerId: DotyposCustomerId,
      payload:
        | UpdateCustomerRequest
        | ((customer: DotyposCustomer) => UpdateCustomerRequest | null),
      operation: PatchCustomerOperation,
      holds?: (customer: DotyposCustomer) => boolean,
      settleOnObservedHold = false
    ) {
      const normalizedCustomerId = yield* normalizeInputIdentifier(
        DotyposCustomerIdSchema,
        customerId,
        "Customer ID",
        operation
      );

      const { etag, record } = yield* readCustomerVersion(
        normalizedCustomerId,
        operation
      );
      let write: UpdateCustomerRequest;
      if (Predicate.isFunction(payload)) {
        const customer = yield* decodeProviderEntity(DotyposCustomerSchema, {
          operation,
          request: "customer.version",
        })(record);
        if (customer.id !== normalizedCustomerId) return customer;
        const prepared = payload(customer);
        if (prepared === null) return customer;
        write = prepared;
      } else {
        write = payload;
      }

      return yield* patchCustomerVersion({
        customerId: normalizedCustomerId,
        etag,
        payload: write,
        operation,
      }).pipe(
        Effect.catchIf(isReplayConflict("customer.patch"), (uncertain) =>
          holds
            ? settleCustomerReplay({
                customerId: normalizedCustomerId,
                payload: write,
                operation,
                holds,
                replayedEtag: etag,
                uncertain,
                settleOnObservedHold,
              })
            : Effect.fail(uncertain)
        )
      );
    }
  );

  /**
   * None means the ETag read or a first PATCH answered 404. After an
   * uncertain attempt the failure is DotyposUncertain, so it never reads as
   * none.
   */
  const noneWhenCustomerMissing = <E extends DotyposConditionalWriteFailure>(
    write: Effect.Effect<DotyposCustomer, E>
  ) =>
    write.pipe(
      Effect.map(Option.some),
      Effect.catchIf(isNotFound, () =>
        Effect.succeed(Option.none<DotyposCustomer>())
      )
    );

  const patchCustomer = (
    customerId: DotyposCustomerId,
    payload: UpdateCustomerRequest
  ) =>
    noneWhenCustomerMissing(
      updateCustomerVersion(customerId, payload, "patchCustomer")
    );

  const setCustomerDiscountGroup = Effect.fn(
    "DotyposService.setCustomerDiscountGroup"
  )(function* (
    customerId: DotyposCustomerId,
    discountGroupId: DotyposDiscountGroupId | null
  ) {
    const normalizedDiscountGroupId = discountGroupId
      ? yield* normalizeInputIdentifier(
          DotyposDiscountGroupIdSchema,
          discountGroupId,
          "Discount group ID",
          "setCustomerDiscountGroup"
        )
      : null;

    return yield* updateCustomerVersion(
      customerId,
      { _discountGroupId: normalizedDiscountGroupId },
      "setCustomerDiscountGroup",
      (customer) =>
        (customer._discountGroupId ?? null) === normalizedDiscountGroupId
    );
  });

  const updateCustomerBillingDetails = Effect.fn(
    "DotyposService.updateCustomerBillingDetails"
  )((customerId: DotyposCustomerId, details: DotyposCustomerBillingDetails) =>
    updateCustomerVersion(
      customerId,
      details,
      "updateCustomerBillingDetails",
      holdsCustomerBillingDetails(details)
    )
  );

  /** Writes the trimmed details; see toCustomerDetailsUpdate for the phone. */
  const updateCustomerDetails = Effect.fn(
    "DotyposService.updateCustomerDetails"
  )((customerId: DotyposCustomerId, details: DotyposCustomerDetails) => {
    const update = toCustomerDetailsUpdate(details);
    return updateCustomerVersion(
      customerId,
      update,
      "updateCustomerDetails",
      holdsCustomerDetails(update)
    );
  });

  const updateCustomerProfile = Effect.fn(
    "DotyposService.updateCustomerProfile"
  )(function* (customerId: DotyposCustomerId, profile: DotyposCustomerProfile) {
    const update = toCustomerProfileUpdate(profile);
    return yield* noneWhenCustomerMissing(
      updateCustomerVersion(
        customerId,
        update,
        "updateCustomerProfile",
        holdsCustomerProfile(update)
      )
    );
  });

  const expireCustomer = Effect.fn("DotyposService.expireCustomer")(function* (
    customerId: DotyposCustomerId,
    policy?: "confirm-expired"
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (policy === "confirm-expired") {
      // Same-value PATCH advances the ETag. If an outstanding activation
      // wins first, If-Match fails. Never replay a stale expiry against a
      // different version or change an active customer's state here.
      return yield* noneWhenCustomerMissing(
        updateCustomerVersion(
          customerId,
          (customer) =>
            customer.expireDate &&
            customerLifecycle(customer, new Date(now)) === "expired"
              ? { expireDate: customer.expireDate }
              : null,
          "expireCustomer"
        )
      );
    }
    const expireDate = new Date(
      now - customerExpiryLeadMilliseconds
    ).toISOString();
    return yield* noneWhenCustomerMissing(
      updateCustomerVersion(
        customerId,
        { expireDate },
        "expireCustomer",
        (customer) => customerLifecycle(customer, new Date(now)) === "expired"
      )
    );
  });

  const reactivateCustomer = Effect.fn("DotyposService.reactivateCustomer")(
    function* (customerId: DotyposCustomerId, provisioningId?: string) {
      if (provisioningId === undefined) {
        return yield* noneWhenCustomerMissing(
          updateCustomerVersion(
            customerId,
            { expireDate: null },
            "reactivateCustomer",
            (customer) => !customer.deleted && customer.expireDate == null
          )
        );
      }

      if (!isCustomerProvisioningId(provisioningId)) {
        return yield* dotyposInvalidRequest(
          "reactivateCustomer",
          "Customer provisioning ID must be a UUID"
        );
      }

      const now = yield* Clock.currentTimeMillis;
      const holdsProvisionedReactivation = (customer: DotyposCustomer) =>
        !customer.deleted &&
        customer.expireDate == null &&
        hasCustomerProvisioningMarker(customer, provisioningId);

      return yield* noneWhenCustomerMissing(
        updateCustomerVersion(
          customerId,
          (customer) => {
            if (
              customer.deleted ||
              customerLifecycle(customer, new Date(now)) !== "expired"
            ) {
              return null;
            }
            const internalNote = appendCustomerProvisioningMarker(
              customer.internalNote,
              provisioningId
            );
            if (internalNote.length > 1000) return null;
            return {
              expireDate: null,
              internalNote,
            };
          },
          "reactivateCustomer",
          holdsProvisionedReactivation,
          true
        )
      );
    }
  );

  const getTables = Effect.fn("getTables")(
    function* () {
      yield* Effect.logInfo("Dotypos tables load started");

      const call = { operation: "getTables", request: "tables.list" } as const;
      const { items: tables, pageCount } = yield* loadDotyposPages({
        call,
        loadPage: (page) =>
          runDotyposRequest(
            client.getTables(config.cloudId, {
              params: { limit: 100, page },
            }),
            call
          ).pipe(
            Effect.flatMap((result) =>
              decodeProviderPage(DotyposTableSchema, result, call)
            )
          ),
      }).pipe(retryDotyposRequest(call.request));

      yield* Effect.annotateLogsScoped({
        tableCount: tables.length,
        pageCount,
      });
      yield* Effect.logInfo("Dotypos tables load completed");
      return tables;
    },
    (effect) =>
      effect.pipe(
        Effect.scoped,
        Effect.tapError((error) =>
          Effect.logError("Dotypos tables load failed", { error })
        )
      )
  );

  const readReservationPage = <Request extends DotyposRequest>(input: {
    readonly query: ReservationListQuery;
    readonly page: number;
    readonly call: DotyposCall<Request>;
  }) =>
    runDotyposRequest(
      client.listReservations(config.cloudId, {
        params: {
          limit: dotyposMaximumPageSize,
          page: input.page,
          ...(input.query.filter && { filter: input.query.filter }),
          ...(input.query.sort && { sort: input.query.sort }),
        },
      }),
      input.call
    ).pipe(
      emptyFirstPageWhenNotFound(input.page),
      Effect.flatMap((result) =>
        decodeProviderPage(DotyposReservationSchema, result, input.call)
      )
    );

  const loadReservations = (
    query: ReservationListQuery,
    operation: "listReservations" | "listActiveReservationsOverlapping"
  ) => {
    const call = { operation, request: "reservations.list" } as const;
    return loadDotyposPages({
      call,
      loadPage: (page) => readReservationPage({ query, page, call }),
    }).pipe(retryDotyposRequest(call.request));
  };

  const listReservations = Effect.fn("listReservations")(function* (
    options: ReservationListOptions = {}
  ) {
    const query = yield* reservationListQuery(options, "listReservations");
    const { items: reservations } = yield* loadReservations(
      query,
      "listReservations"
    );
    return reservations;
  });

  /**
   * Reads one page of reservations. It sends exactly one list request and
   * never retries it, so every call costs one request against the Dotypos
   * rate limit and the caller decides when to try again.
   */
  const listReservationsPage = Effect.fn("listReservationsPage")(function* (
    options: ReservationListOptions & { readonly page: number }
  ) {
    yield* validateReservationPageNumber(options.page, "listReservationsPage");
    const query = yield* reservationListQuery(options, "listReservationsPage");
    return yield* readSingleReservationPage({
      query,
      page: options.page,
      operation: "listReservationsPage",
    });
  });

  /**
   * Reads one page of the reservations still `NEW` or `CONFIRMED` that
   * overlap the interval. Like {@link listReservationsPage}, it sends exactly
   * one list request and never retries it.
   */
  const listActiveReservationsPage = Effect.fn("listActiveReservationsPage")(
    function* (interval: DotyposReservationInterval, page: number) {
      yield* validateReservationPageNumber(page, "listActiveReservationsPage");
      const filter = yield* getActiveReservationOverlapFilter(
        interval,
        "listActiveReservationsPage"
      );
      return yield* readSingleReservationPage({
        query: { filter },
        page,
        operation: "listActiveReservationsPage",
      });
    }
  );

  const readSingleReservationPage = (input: {
    readonly query: ReservationListQuery;
    readonly page: number;
    readonly operation: "listReservationsPage" | "listActiveReservationsPage";
  }) => {
    const call = {
      operation: input.operation,
      request: "reservations.page",
    } as const;
    return readReservationPage({
      query: input.query,
      page: input.page,
      call,
    }).pipe(
      retryDotyposRequest(call.request),
      Effect.flatMap((result) =>
        getNextDotyposPageNumber({
          currentPage: input.page,
          nextPage: result.nextPage,
          call,
        }).pipe(
          Effect.map(
            (nextPage): ReservationPage => ({
              reservations: result.data ?? [],
              nextPage: Option.fromUndefinedOr(nextPage),
            })
          )
        )
      )
    );
  };

  const listActiveReservationsOverlapping = Effect.fn(
    "listActiveReservationsOverlapping"
  )(
    function* (interval: DotyposReservationInterval) {
      yield* Effect.logInfo("Dotypos active reservations load started");

      const filter = yield* getActiveReservationOverlapFilter(
        interval,
        "listActiveReservationsOverlapping"
      );
      const { items: reservations, pageCount } = yield* loadReservations(
        { filter },
        "listActiveReservationsOverlapping"
      );

      yield* Effect.annotateLogsScoped({
        reservationCount: reservations.length,
        pageCount,
      });
      yield* Effect.logInfo("Dotypos active reservations load completed");
      return reservations;
    },
    (effect) =>
      effect.pipe(
        Effect.scoped,
        Effect.tapError((error) =>
          Effect.logError("Dotypos active reservations load failed", { error })
        )
      )
  );

  const getProducts = Effect.fn("getProducts")(function* (options: {
    categoryId?: DotyposCategoryId;
    includeDeleted?: boolean;
  }) {
    const call = {
      operation: "getProducts",
      request: "products.list",
    } as const;
    return yield* loadAllDotyposPages({
      call,
      loadPage: (page) =>
        runDotyposRequest(
          client.getProducts(config.cloudId, {
            params: {
              limit: 100,
              page,
              ...(options?.categoryId && {
                filter: `_categoryId|eq|${options.categoryId}`,
              }),
            },
          }),
          call
        ),
    }).pipe(
      Effect.flatMap((products) =>
        decodeProviderEntities(DotyposProductSchema, products, call)
      ),
      Effect.map((products: readonly DotyposProduct[]) =>
        options?.includeDeleted
          ? products
          : products.filter((product) => !product.deleted)
      ),
      retryDotyposRequest(call.request)
    );
  });

  const getCategories = Effect.fn("getCategories")(function* () {
    const call = {
      operation: "getCategories",
      request: "categories.list",
    } as const;
    const categories = yield* loadAllDotyposPages({
      call,
      loadPage: (page) =>
        runDotyposRequest(
          client.getCategories(config.cloudId, {
            params: { limit: 100, page },
          }),
          call
        ),
    }).pipe(retryDotyposRequest(call.request));
    return yield* decodeProviderEntities(
      DotyposCategorySchema,
      categories,
      call
    );
  });

  return {
    createReservation,
    updateReservation,
    cancelReservation,
    setReservationStatusIfMatches,
    setReservationStatusIf,
    reassignReservationCustomerIfMatches,
    confirmReservation,
    restoreCancelledReservation,
    getReservation,
    getReservationWithoutCustomer,
    getReservationStatus,
    getCustomer,
    getCustomersByIds,
    getReservationsByIds,
    listCustomerChanges,
    createCustomer,
    patchCustomer,
    expireCustomer,
    reactivateCustomer,
    updateCustomerProfile,
    searchCustomers,
    getCustomerDiscountGroup,
    getDiscountGroups,
    setCustomerDiscountGroup,
    updateCustomerBillingDetails,
    updateCustomerDetails,
    findCustomer,
    findOrCreateCustomer,
    getTables,
    listReservations,
    listReservationsPage,
    listActiveReservationsPage,
    listActiveReservationsOverlapping,
    getProducts,
    getCategories,
  };
}).pipe(Effect.annotateLogs("service", "DotyposService"));

export class DotyposService extends Context.Service<
  DotyposService,
  IDotyposService
>()("DotyposService") {
  static Default = Layer.effect(this, makeDotyposService);

  static Live = this.Default.pipe(
    Layer.provide(DotyposGeneratedClient.Default),
    Layer.provide(DotyposAccessToken.Default),
    Layer.provide(FetchHttpClient.layer)
  );
}
