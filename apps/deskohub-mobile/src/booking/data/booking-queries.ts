import type {
  CustomerAvailabilityQuery,
  CustomerBookingSelection,
  CustomerLocale,
  CustomerMeetingRoomDuration,
} from "@deskohub/workspace-customer-api";
import { customerAvailabilityReplacementHeader } from "@deskohub/workspace-customer-api";
import type { DiscoveryAdapter } from "@deskohub/workspace-ports";
import { Clock, Duration, Effect, Equal, Hash } from "effect";
import { Atom } from "effect/reactivity";
import { refreshOnAccountConsentChange } from "../../consent/account-consent-release";
import { CustomerApi } from "../../customer-api/customer-api.service";
import { customerDataRuntime } from "../../customer-api/customer-data-runtime";
import { customerRead } from "../../customer-api/customer-request";
import {
  type BookingSelection,
  selectionKey,
  withoutAbsentOptions,
} from "../selection/booking-selection";
import {
  addDays,
  type PragueDate,
  pragueMidnight,
} from "../selection/prague-date";
import { TeamTableSlotUnavailable } from "./booking-query-error";

/**
 * What the booking selection and review screens read before checkout, on the
 * account's data runtime. Every read goes through `customerRead`; the
 * `accountRead` flag follows the server's budget class for the endpoint
 * (`customerRequestBudgetClasses.booking` in
 * apps/deskohub-workspace/features/customer-api/customer-request-budget.ts):
 * offerings, availability, meeting-room start times and quotes are
 * `catalog-read`, with their own per-account budget beside the general one,
 * Team Table quotes are `dotypos-read`, and legal documents are
 * `workspace-only`. These endpoints do not spend the app's advisory
 * `AccountReadBudget`. Each
 * catalog read stays cached for its `catalogIdleTTL` after the last screen
 * showing it leaves. Errors stay typed; screens map them with
 * `toBookingQueryError`.
 */

/**
 * How long each catalog read stays cached once no screen shows it, so a
 * customer stepping back to a family, date or duration they just viewed
 * reuses the read instead of spending the account's `catalog-read` budget
 * again. The registry drops the read after this idle time; showing it again
 * within the time keeps it and restarts the time, so this bounds how long a
 * read waits unseen, not how old it gets.
 */
export const catalogIdleTTL = {
  /**
   * Offerings change only when the catalog or its prices are edited, and
   * the price checkout charges comes from the quote, so an offering list a
   * few minutes old costs nothing.
   */
  offerings: Duration.minutes(10),
  /**
   * Availability and meeting-room start times are advisory and may be a few
   * minutes old: checkout checks the selection again. Two minutes covers a
   * customer comparing a few dates or durations, and a date left for longer
   * is read again rather than showing a slot taken meanwhile as free.
   */
  availability: Duration.minutes(2),
  /**
   * A quote carries the `advertisedPriceToken` checkout redeems, so the TTL
   * never serves one older than a mounted quote would be: an idle quote's
   * refresh still falls due at `quoteRefreshInterval` and marks it stale,
   * and a screen coming back to a quote that old reads it again
   * (`quoteFamily`), even one whose refresh failed, so stepping back never
   * redeems a lapsed token into CustomerQuoteExpired. A minute covers
   * stepping back to a selection just priced.
   */
  quote: Duration.minutes(1),
} as const;

/**
 * Each catalog endpoint, including Team Table quotes, declares its own
 * server budget outside the account read budget.
 */
const catalogRead = customerRead({ accountRead: false });
/** The legal documents' versions are Workspace data. */
const workspaceRead = customerRead({ accountRead: false });

const bookingApi = Effect.map(
  Effect.service(CustomerApi),
  (api) => api.booking
);

const teamTableApi = Effect.map(
  Effect.service(CustomerApi),
  (api) => api.teamTable
);

/**
 * The shortest wait before offerings are read again for a new Prague day,
 * so a server still answering for the day before (its clock a little behind
 * the device's) is asked again at the booking clock's pace, not in a loop.
 */
export const offeringsRolloverRetryDelay = Duration.seconds(30);

/**
 * Schedules the offerings' next read for the Prague midnight that ends
 * their `advertisedOn`, in the atom's lifetime: their prices and bookable
 * dates are for that day, so a screen never keeps a window past midnight.
 * Like a quote's refresh, a read falling due while no screen shows the
 * offerings only marks them stale.
 */
const refreshOfferingsAfter = (
  get: Atom.AtomContext,
  advertisedOn: PragueDate
) =>
  Clock.currentTimeMillis.pipe(
    Effect.map((now) =>
      Duration.millis(
        Math.max(
          pragueMidnight(addDays(advertisedOn, 1)).getTime() - now,
          Duration.toMillis(offeringsRolloverRetryDelay)
        )
      )
    ),
    Effect.flatMap(Effect.sleep),
    Effect.andThen(Effect.sync(() => get.refreshSelf())),
    Effect.forkScoped
  );

/**
 * Every offering with its advertised price and bookable dates, in the
 * customer's language, read again once the Prague day they're for ends.
 */
const makeBookingOfferingsAtom = Atom.family((locale: CustomerLocale) =>
  customerDataRuntime
    .atom((get) =>
      Effect.flatMap(bookingApi, (booking) =>
        booking.listOfferings({ query: { locale } })
      ).pipe(
        catalogRead,
        Effect.tap(({ advertisedOn }) =>
          refreshOfferingsAfter(get, advertisedOn)
        ),
        refreshOnAccountConsentChange(get)
      )
    )
    .pipe(Atom.setIdleTTL(catalogIdleTTL.offerings))
);

/** One availability read: the query, and the pay state a change replaces. */
export interface BookingAvailabilityRequest {
  readonly query: typeof CustomerAvailabilityQuery.Type;
  /**
   * While the customer changes a held booking, its `payStateToken`, so the
   * booking it holds doesn't count against itself.
   */
  readonly replacingPayStateToken?: string;
}

const replacementHeaders = (token: string | undefined) =>
  token === undefined ? {} : { [customerAvailabilityReplacementHeader]: token };

export const teamTableOfferingsAtom = Atom.family((locale: CustomerLocale) =>
  customerDataRuntime
    .atom((get) =>
      Effect.flatMap(teamTableApi, (api) =>
        api.listOfferings({ query: { locale } })
      ).pipe(
        catalogRead,
        Effect.tap(({ advertisedOn }) =>
          refreshOfferingsAfter(get, advertisedOn)
        ),
        refreshOnAccountConsentChange(get)
      )
    )
    .pipe(Atom.setIdleTTL(catalogIdleTTL.offerings))
);

type TeamTableCalendarRequest = {
  readonly seats: number;
  readonly replacingPayStateToken?: string;
};

export const teamTableCalendarAtom = Atom.family(
  ({ seats, replacingPayStateToken }: TeamTableCalendarRequest) =>
    customerDataRuntime
      .atom((get) =>
        Effect.flatMap(teamTableApi, (api) =>
          api.getAvailability({
            query: { seats },
            headers: replacementHeaders(replacingPayStateToken),
          })
        ).pipe(
          catalogRead,
          Effect.tap(({ from }) => refreshOfferingsAfter(get, from))
        )
      )
      .pipe(Atom.setIdleTTL(catalogIdleTTL.availability))
);

type TeamTableSlotsRequest = TeamTableCalendarRequest & {
  readonly date: PragueDate;
};

export const teamTableSlotsAtom = Atom.family(
  ({ seats, date, replacingPayStateToken }: TeamTableSlotsRequest) =>
    customerDataRuntime
      .atom(
        Effect.flatMap(teamTableApi, (api) =>
          api.getSlots({
            query: { seats, date },
            headers: replacementHeaders(replacingPayStateToken),
          })
        ).pipe(catalogRead)
      )
      .pipe(Atom.setIdleTTL(catalogIdleTTL.availability))
);

/**
 * Advisory availability for a query; checkout checks again. Keyed by the
 * request's structure, so equal queries share one read.
 */
const makeBookingAvailabilityAtom = Atom.family(
  ({ query, replacingPayStateToken }: BookingAvailabilityRequest) =>
    customerDataRuntime
      .atom(
        Effect.flatMap(bookingApi, (booking) =>
          booking.getAvailability({
            query,
            headers: replacementHeaders(replacingPayStateToken),
          })
        ).pipe(catalogRead)
      )
      .pipe(Atom.setIdleTTL(catalogIdleTTL.availability))
);

/** The free meeting-room starts on a Prague date for a duration. */
export interface MeetingRoomStartTimesRequest {
  readonly date: string;
  readonly duration: CustomerMeetingRoomDuration;
  readonly replacingPayStateToken?: string;
}

export const meetingRoomStartTimesAtom = Atom.family(
  ({ date, duration, replacingPayStateToken }: MeetingRoomStartTimesRequest) =>
    customerDataRuntime
      .atom(
        Effect.flatMap(bookingApi, (booking) =>
          booking.getMeetingRoomStartTimes({
            query: { date, duration },
            headers: replacementHeaders(replacingPayStateToken),
          })
        ).pipe(catalogRead)
      )
      .pipe(Atom.setIdleTTL(catalogIdleTTL.availability))
);

/**
 * The meeting-room calendar over the booking range: the days with no free
 * start of any length, and per length the days without a free start of it.
 */
export const meetingRoomUnavailableDatesAtom = customerDataRuntime
  .atom(
    Effect.flatMap(bookingApi, (booking) =>
      booking.getMeetingRoomUnavailableDates({ query: {}, headers: {} })
    ).pipe(catalogRead)
  )
  .pipe(Atom.setIdleTTL(catalogIdleTTL.availability));

/**
 * One selection priced in one language, with a meeting room's early setup
 * when the customer asked for it; equal when their keys are.
 */
export class BookingQuoteRequest implements Equal.Equal {
  readonly key: string;

  constructor(
    readonly selection: BookingSelection,
    readonly locale: CustomerLocale,
    readonly earlySetup = false
  ) {
    this.key = `${selectionKey(selection)}${earlySetup ? "\u0000early-setup" : ""}`;
  }

  [Equal.symbol](that: unknown) {
    return (
      that instanceof BookingQuoteRequest &&
      that.key === this.key &&
      that.locale === this.locale
    );
  }

  [Hash.symbol]() {
    return Hash.string(`${this.locale}\u0000${this.key}`);
  }
}

/**
 * How often a mounted quote is read again, as the site's booking pages do,
 * so its `advertisedPriceToken` stays fresh while the customer decides.
 */
export const quoteRefreshInterval = Duration.minutes(4);

/** The selection as a quote's query string carries it. */
const quoteQuery = (
  selection: CustomerBookingSelection,
  locale: CustomerLocale,
  earlySetup: boolean
) => {
  const { coffee, funding, ...fields } = withoutAbsentOptions(selection);
  return {
    ...fields,
    ...(funding && { passId: funding.passId }),
    ...(coffee === undefined
      ? {}
      : { coffee: coffee ? ("true" as const) : ("false" as const) }),
    ...(earlySetup && { earlySetup: "true" as const }),
    locale,
  };
};

/**
 * Schedules the quote's next read in the atom's lifetime: dropping the quote
 * or a refetch interrupts the wait. A read that falls due while no screen
 * shows the quote reads nothing and only marks it stale.
 *
 * The server budgets quote reads by endpoint class. Once it answers 429
 * the quote fails as CustomerRateLimited, and a
 * failed read schedules nothing, so automatic reads stop until the quote is
 * read again (a selection change or the screen's retry).
 */
const refreshQuoteLater = (get: Atom.AtomContext) =>
  Effect.sleep(quoteRefreshInterval).pipe(
    Effect.andThen(Effect.sync(() => get.refreshSelf())),
    Effect.forkScoped
  );

const readQuote = ({ selection, locale, earlySetup }: BookingQuoteRequest) =>
  Effect.gen(function* () {
    const api = yield* CustomerApi;
    if (selection.family === "table") {
      const { date, seats, startTime, endTime } = selection;
      return yield* api.teamTable
        .getQuote({
          query: { date, seats, startTime, endTime, locale },
        })
        .pipe(
          Effect.catchTag("CustomerSelectionUnavailable", () =>
            Effect.fail(new TeamTableSlotUnavailable())
          )
        );
    }
    return yield* api.booking.getQuote({
      query: quoteQuery(selection, locale, earlySetup),
    });
  });

const quoteReadFamily = Atom.family((request: BookingQuoteRequest) =>
  customerDataRuntime
    .atom((get) =>
      readQuote(request).pipe(
        catalogRead,
        Effect.tap(() => refreshQuoteLater(get))
      )
    )
    .pipe(Atom.setIdleTTL(catalogIdleTTL.quote))
);

/**
 * The quote a screen shows: a screen that comes back to a quote read
 * `quoteRefreshInterval` or longer ago reads it again. That covers a quote
 * whose refresh failed, which a mounted screen keeps with its last success,
 * so stepping back never redeems a lapsed token.
 */
const quoteFamily = Atom.family((request: BookingQuoteRequest) =>
  Atom.swr(quoteReadFamily(request), { staleTime: quoteRefreshInterval })
);

/**
 * The anonymous quote of a complete selection, read again every
 * `quoteRefreshInterval` while mounted. A meeting room's quote lists the
 * early setup the customer asked for.
 */
const makeBookingQuoteAtom = (
  selection: BookingSelection,
  locale: CustomerLocale,
  { earlySetup = false }: { readonly earlySetup?: boolean } = {}
) => quoteFamily(new BookingQuoteRequest(selection, locale, earlySetup));

/** The terms and operating rules at their current versions. */
export const legalDocumentsAtom = Atom.family((locale: CustomerLocale) =>
  customerDataRuntime.atom(
    Effect.flatMap(bookingApi, (booking) =>
      booking.listLegalDocuments({ query: { locale } })
    ).pipe(workspaceRead)
  )
);

/** Both Expo builds resolve these reads through the same customer API. */
export const bookingDiscovery = {
  offerings: makeBookingOfferingsAtom,
  availability: makeBookingAvailabilityAtom,
  quote: makeBookingQuoteAtom,
} satisfies DiscoveryAdapter<(...args: never[]) => unknown>;

export const {
  availability: bookingAvailabilityAtom,
  offerings: bookingOfferingsAtom,
  quote: bookingQuoteAtom,
} = bookingDiscovery;
