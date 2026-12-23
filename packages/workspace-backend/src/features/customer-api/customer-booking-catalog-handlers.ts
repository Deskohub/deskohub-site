import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  type CustomerAvailability,
  type CustomerBookingOfferings,
  type CustomerBookingQuote,
  CustomerBookingSelectionInvalid,
  type CustomerBookingSelectionQuery,
  type CustomerOffering,
  customerAvailabilityReplacementHeader,
} from "@deskohub/workspace-customer-api";
import type { AdvertisedPrice } from "@deskohub/workspace-domain/features/checkout/advertised-price";
import { getMeetingRoomCheckoutSummary } from "@deskohub/workspace-domain/features/checkout/checkout-summary-meeting-room";
import {
  getPublicOpeningHours,
  type PublicOffering,
} from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { getReservationQuoteDiscount } from "@deskohub/workspace-domain/features/checkout/reservation-quote-schema";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { getBookableDates } from "@deskohub/workspace-domain/features/reservation/bookable-dates";
import {
  canCoworkTierHaveOvernightStay,
  getOvernightStayTimes,
} from "@deskohub/workspace-domain/features/reservation/cowork-stay";
import { getMeetingRoomReservationDurationKey } from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation-duration";
import { getCoworkDayHours } from "@deskohub/workspace-domain/features/reservation/open-space-hours";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { coworkReservationKind } from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import { getSelectionPath } from "@deskohub/workspace-domain/features/reservation/selection-path";
import {
  getMeetingRoomUnavailableDatesQuery,
  parseMeetingRoomStartTimesQuery,
  parseWorkspaceAvailabilityQuery,
  type WorkspaceAvailability,
  type WorkspaceAvailabilityQuery,
} from "@deskohub/workspace-domain/features/reservation/workspace-availability";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Data, Effect, Layer, Match, Option, Struct } from "effect";
import { providePerRequest } from "../../shared/backend/provide-per-request";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { buildAdvertisedPrice } from "../checkout/backend/checkout/advertised-price";
import { loadPublicOfferings } from "../checkout/backend/checkout/public-offerings";
import { getPaymentSubmitLegalDocuments } from "../legal/payment-submit-evidence";
import { MeetingRoomReleaseGate } from "../meeting-room/backend/meeting-room-release-gate";
import { resolveBookingQuoteSelection } from "../reservation/backend/booking-selection";
import { buildEntryPackBookingQuote } from "../reservation/backend/entry-pack-booking-quote";
import { OvernightStayReleaseGate } from "../reservation/backend/overnight-stay-release-gate";
import { AvailabilityQueryInvalid } from "../reservation/backend/workspace-availability.service";
import {
  answerSessionApiFailure,
  type CustomerSessionApiFailure,
} from "./customer-api-failure";
import type {
  CustomerBookingEndpointName,
  CustomerBookingHandlers,
} from "./customer-booking-endpoint";
import {
  type CustomerBookingCatalogLayerSet,
  CustomerBookingCatalogLayers,
} from "./customer-booking-request-layers";
import {
  answerBookingSelectionFailure,
  toBookingSelectionInput,
  withEarlySetup,
} from "./customer-booking-selection";
import { toCustomerCheckoutSummary } from "./customer-checkout-summary";

/**
 * A public sale source couldn't answer, so the prices may miss a sale. The
 * booking pages still show them; the API answers unavailable instead, so a
 * client retries rather than starting checkout from a price that changes.
 */
export class SalePricesUnavailable extends Data.TaggedError(
  "SalePricesUnavailable"
) {}

/** The booking catalog's endpoints, which a booking reads before checkout. */
export type CustomerBookingCatalogEndpointName =
  | "listOfferings"
  | "getAvailability"
  | "getMeetingRoomStartTimes"
  | "getMeetingRoomUnavailableDates"
  | "getQuote"
  | "listLegalDocuments";

/**
 * Attaches the booking catalog's handlers. Each endpoint builds its read
 * from `CustomerBookingCatalogLayers` and answers a read that fails as
 * unavailable; offerings and availability read the same shared snapshots
 * the booking pages read. The offerings and the quote read release gates,
 * so they build their Layers per request with `providePerRequest`;
 * availability's Layers keep nothing for a request.
 *
 * The offerings list the meeting room only while its release gate is open,
 * as the office only while office reservations are. The meeting room's start
 * times and quotes still answer, since the website's reservation page still
 * books it while the gate hides it.
 */
export const handleCustomerBookingCatalog = <R>(
  handlers: CustomerBookingHandlers<
    R,
    Exclude<CustomerBookingEndpointName, CustomerBookingCatalogEndpointName>
  >
) =>
  Effect.gen(function* () {
    const {
      pricing,
      inventory,
      availability,
      availabilityLoads,
      sealedStateKeys,
      entryPackQuote,
      releases,
      teamTableRelease,
    } = yield* CustomerBookingCatalogLayers;
    const authentication = Layer.succeed(
      CustomerAuthentication,
      yield* CustomerAuthentication
    );

    /**
     * What the offerings read: anonymous prices, the office capacity, and
     * the gates that decide which offerings the catalog lists.
     */
    const offerings = Layer.mergeAll(
      pricing.pipe(Layer.provideMerge(releases.referral)),
      inventory,
      releases.meetingRoom,
      releases.office,
      releases.overnightStay
    );

    /**
     * What a quote reads beyond the offerings: the keys that seal it for the
     * checkout it starts.
     */
    const quoting = Layer.mergeAll(
      offerings,
      sealedStateKeys,
      teamTableRelease
    );

    return handlers
      .handle("listOfferings", ({ query: { locale } }) =>
        loadPublicOfferings(locale).pipe(
          Effect.filterOrFail(
            ({ complete }) => complete,
            () => new SalePricesUnavailable()
          ),
          Effect.bind(
            "overnightStayOffered",
            () => OvernightStayReleaseGate.isOpen
          ),
          Effect.bind(
            "meetingRoomOffered",
            () => MeetingRoomReleaseGate.isOpen
          ),
          Effect.map(
            (listing): CustomerBookingOfferings => ({
              advertisedOn: listing.advertisedOn.toString(),
              openingHours: getPublicOpeningHours(locale),
              offerings: listing.offerings
                .filter(
                  ({ kind }) =>
                    kind !== "meeting-room" || listing.meetingRoomOffered
                )
                .map((offering) => toCustomerOffering(offering, listing)),
            })
          ),
          providePerRequest(offerings),
          answerSessionApiFailure("customerApi.listOfferings")
        )
      )
      .handle("getAvailability", ({ query, headers }) =>
        parseAvailabilityQuery(
          parseWorkspaceAvailabilityQuery,
          new URLSearchParams(definedEntries(query))
        ).pipe(
          Effect.tap(ensureAvailabilityStayOffered(releases.overnightStay)),
          Effect.flatMap((parsed) =>
            availabilityLoads
              .availability({
                query: parsed,
                replacementToken:
                  headers[customerAvailabilityReplacementHeader],
              })
              .pipe(
                Effect.map(toCustomerAvailability),
                Effect.provide(availability),
                answerSessionApiFailure("customerApi.getAvailability")
              )
          )
        )
      )
      .handle("getMeetingRoomStartTimes", ({ query, headers }) =>
        parseAvailabilityQuery(
          parseMeetingRoomStartTimesQuery,
          new URLSearchParams({
            kind: "meeting-room",
            mode: "start-times",
            ...query,
          })
        ).pipe(
          Effect.flatMap((parsed) =>
            availabilityLoads
              .meetingRoomStartTimes({
                query: parsed,
                replacementToken:
                  headers[customerAvailabilityReplacementHeader],
              })
              .pipe(
                Effect.provide(availability),
                answerSessionApiFailure("customerApi.getMeetingRoomStartTimes")
              )
          )
        )
      )
      .handle("getMeetingRoomUnavailableDates", ({ query, headers }) =>
        currentInstant.pipe(
          Effect.flatMap((now) =>
            availabilityLoads.meetingRoomUnavailableDates({
              query: getMeetingRoomUnavailableDatesQuery({
                ...query,
                today: getCurrentWorkspaceDate(now).toString(),
              }),
              replacementToken: headers[customerAvailabilityReplacementHeader],
            })
          ),
          Effect.provide(availability),
          answerAvailabilityRangeFailure(
            "customerApi.getMeetingRoomUnavailableDates"
          )
        )
      )
      .handle("getQuote", ({ query }) =>
        quoteSelection(
          query,
          entryPackQuote.pipe(Layer.provide(authentication))
        ).pipe(
          providePerRequest(quoting),
          answerBookingSelectionFailure("customerApi.getQuote")
        )
      )
      .handle("listLegalDocuments", ({ query: { locale } }) =>
        Effect.succeed({ documents: getPaymentSubmitLegalDocuments(locale) })
      );
  });

type QuoteQuery = typeof CustomerBookingSelectionQuery.Type & {
  readonly locale: Locale;
  readonly earlySetup?: "true" | "false";
};

/**
 * Prices a selection the way the agent tools' `get_quote` does: resolved as
 * the booking pages accept it, then advertised with the signed quote a
 * checkout starts from.
 */
const quoteSelection = Effect.fn("customerApi.quoteSelection")(function* (
  query: QuoteQuery,
  entryPackQuote: Layer.Layer<
    Layer.Success<CustomerBookingCatalogLayerSet["entryPackQuote"]>,
    Layer.Error<CustomerBookingCatalogLayerSet["entryPackQuote"]>
  >
) {
  const now = yield* currentInstant;
  const { locale, coffee, earlySetup, passId, ...fields } = query;
  const selection = yield* resolveBookingQuoteSelection({
    selection: yield* toBookingSelectionInput({
      ...fields,
      ...(coffee !== undefined && { coffee: coffee === "true" }),
    }),
    locale,
    now,
  });
  const reservation = yield* withEarlySetup(selection, earlySetup === "true");
  const advertised = passId
    ? yield* buildEntryPackBookingQuote({
        reservation,
        passId: orderIdSchema.make(passId),
        locale,
      }).pipe(providePerRequest(entryPackQuote))
    : yield* buildAdvertisedPrice(selection.request).pipe(
        Effect.filterOrFail(
          ({ discountsComplete }) => discountsComplete,
          () => new SalePricesUnavailable()
        )
      );
  if (advertised.kind === "table") {
    return yield* new CustomerBookingSelectionInvalid({ field: "family" });
  }
  const summary =
    advertised.kind === "meeting-room" && reservation.kind === "meeting-room"
      ? getMeetingRoomCheckoutSummary(advertised.quote, reservation)
      : advertised.summary;

  return {
    family: advertised.kind,
    // An entry-funded quote cannot be carried across as a cash booking.
    ...(!passId && {
      websiteSelectionPath: getSelectionPath(
        locale,
        selection.reservationSelection.kind === "meeting-room" &&
          earlySetup === "true"
          ? { ...selection.reservationSelection, earlySetup: true }
          : selection.reservationSelection
      ),
    }),
    ...customerQuoteFields(advertised, now, summary),
  } satisfies CustomerBookingQuote;
});

/** The common priced checkout details of a customer quote. */
export const customerQuoteFields = (
  advertised: Pick<
    AdvertisedPrice,
    "advertisedPriceToken" | "quote" | "summary"
  >,
  now: Temporal.Instant,
  summary = advertised.summary
) => {
  const { payment } = advertised.quote;
  return {
    total: payment.expectedPrice,
    regularPrice: payment.undiscountedPrice,
    discount: getReservationQuoteDiscount(payment),
    quotedAt: now.toString(),
    summary: toCustomerCheckoutSummary(summary),
    advertisedPriceToken: advertised.advertisedPriceToken,
  };
};

/**
 * An overnight availability query is invalid while overnight stays are not
 * offered, as a quote or checkout for one is.
 */
const ensureAvailabilityStayOffered =
  (overnightStayRelease: Layer.Layer<OvernightStayReleaseGate>) =>
  (query: WorkspaceAvailabilityQuery) =>
    query.kind === coworkReservationKind && query.stay === "overnight"
      ? OvernightStayReleaseGate.isOpen.pipe(
          Effect.filterOrFail(
            (open) => open,
            () => new CustomerBookingSelectionInvalid({ field: "stay" })
          ),
          Effect.asVoid,
          providePerRequest(overnightStayRelease)
        )
      : Effect.void;

/**
 * Reads the query the way the availability route does, so both accept the
 * same combinations. The contract already checked each value's format; what
 * the route's parser still refuses, such as a meeting-room interval no
 * booking spans, is invalid.
 */
const parseAvailabilityQuery = <Query>(
  parse: (searchParams: URLSearchParams) => Option.Option<Query>,
  searchParams: URLSearchParams
): Effect.Effect<Query, CustomerBookingSelectionInvalid> =>
  Option.match(parse(searchParams), {
    onNone: () => Effect.fail(new CustomerBookingSelectionInvalid({})),
    onSome: Effect.succeed,
  });

/**
 * Answers a range the availability service refuses, such as one longer than
 * the calendar, as an invalid selection, and every other failure as
 * `answerSessionApiFailure` does.
 */
const answerAvailabilityRangeFailure =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catch(
        (
          failure
        ): Effect.Effect<
          never,
          | CustomerBookingSelectionInvalid
          | CustomerSessionApiFailure<Exclude<E, AvailabilityQueryInvalid>>
        > =>
          failure instanceof AvailabilityQueryInvalid
            ? Effect.fail(new CustomerBookingSelectionInvalid({}))
            : Effect.fail(failure).pipe(answerSessionApiFailure(operation))
      )
    );

const definedEntries = (
  query: Readonly<Record<string, string | number | undefined>>
) =>
  Object.entries(query).flatMap(([key, value]) =>
    value === undefined ? [] : [[key, String(value)]]
  );

/**
 * The availability the booking pages read, without the date a range query
 * names none for or a summary an untitled calendar event lacks: the contract
 * omits both rather than send them empty. Notice times go out as instants,
 * the only form that app versions 0.1.0 to 0.2.9 can read.
 */
const toCustomerAvailability = ({
  date,
  notices,
  ...availability
}: WorkspaceAvailability): CustomerAvailability => ({
  ...availability,
  ...(date !== undefined && { date }),
  notices: notices.map(({ date: noticeDate, startsAt, endsAt, summary }) => ({
    date: noticeDate,
    startsAt: toWorkspaceInstant(noticeDate, startsAt),
    endsAt: toWorkspaceInstant(noticeDate, endsAt),
    ...(summary !== undefined && { summary }),
  })),
});

/** The instant of a Prague `HH:mm` time on a date; 24:00 is the midnight that ends it. */
const toWorkspaceInstant = (date: string, time: string) => {
  const [hours, minutes] = time.split(":").map(Number);
  return Temporal.PlainDate.from(date)
    .toPlainDateTime()
    .add({ hours, minutes })
    .toZonedDateTime(workspaceSiteConstants.location.timeZone)
    .toInstant()
    .toString();
};

const toCustomerOffering = (
  offering: PublicOffering,
  {
    advertisedOn,
    overnightStayOffered,
  }: {
    readonly advertisedOn: Temporal.PlainDate;
    readonly overnightStayOffered: boolean;
  }
): CustomerOffering => {
  const copy = Struct.pick(offering, ["name", "description", "usage"]);
  const advertisedPrice = offering.advertisedPrice;
  const bookableDates = getBookableDates(offering.kind, advertisedOn);

  return Match.value(offering).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: (cowork): CustomerOffering => ({
        family: "cowork",
        tier: cowork.tier,
        ...copy,
        summary: cowork.summary,
        price: cowork.price,
        advertisedPrice,
        bookableDates,
        addOns: cowork.addOns,
        dayHours: getCoworkDayHours(cowork.tier),
        ...(overnightStayOffered &&
          canCoworkTierHaveOvernightStay(cowork.tier) && {
            overnightStay: getOvernightStayTimes(),
          }),
      }),
      "meeting-room": (meetingRoom): CustomerOffering => ({
        family: "meeting-room",
        duration: getMeetingRoomReservationDurationKey(meetingRoom.duration),
        durationLabel: meetingRoom.durationLabel,
        ...copy,
        facts: meetingRoom.facts,
        price: meetingRoom.price,
        advertisedPrice,
        bookableDates,
      }),
      office: (office): CustomerOffering => ({
        family: "office",
        ...copy,
        price: office.price,
        seatPrice: office.seatPrice,
        ...(office.maximumSeats !== undefined && {
          maximumSeats: office.maximumSeats,
        }),
        maximumDurationHours: office.maximumDurationHours,
        advertisedPrice,
        bookableDates,
      }),
    })
  );
};
