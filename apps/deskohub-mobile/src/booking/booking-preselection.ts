import {
  type CustomerBookedSelection,
  CustomerBookingSelectionQuery,
  CustomerPlainDate,
  type CustomerReservationFamily,
  CustomerTeamTableSelection,
} from "@deskohub/workspace-customer-api";
import { Option, Schema } from "effect";
import type { OpeningSelection } from "./selection/booking-selection";
import { officeDayCount } from "./selection/office-selection";
import type { PragueDate } from "./selection/prague-date";

type RouteParams = Readonly<
  Record<string, string | ReadonlyArray<string> | undefined>
>;

/** What a family screen opens on, from its route. */
export interface BookingPreselection {
  readonly selection: OpeningSelection;
  readonly earlySetup?: boolean;
  /** The visit a dateless link opened, so the next one starts without a date. */
  readonly visit?: string;
}

/**
 * The family screen's route opened on a booked selection ("Book again"):
 * the selection's fields as the customer API's selection query carries them,
 * the family in the path, and early setup beside them.
 */
export const bookAgainHref = ({
  selection: { family, ...fields },
  earlySetup,
}: CustomerBookedSelection) => selectionHref(family, { ...fields, earlySetup });

/**
 * The family screen's route opened on what a finished booking chose, without
 * its date or time. An office's people are added by email, so its seats, and
 * with them the price, start from the customer alone.
 */
export const repeatChoicesHref = ({
  selection,
}: Pick<BookingPreselection, "selection">) => {
  const { family, tier, stay, coffee, monitorOption, duration } = selection;
  return selectionHref(
    family,
    {
      cowork: { tier, stay, coffee, monitorOption },
      "meeting-room": { duration },
      office: { dayCount: officeDayCount(selection) },
    }[family]
  );
};

export const teamTableBookAgainHref = ({
  family,
  ...selection
}: CustomerTeamTableSelection) => selectionHref(family, selection);

export const teamTableBookingHref = (date?: PragueDate) =>
  date === undefined
    ? ("/book/table" as const)
    : selectionHref("table", { date });

/** The Team Table screen opened on only a number of seats. */
export const teamTableSeatsHref = (seats: number) =>
  selectionHref("table", { seats });

const selectionHref = (
  family: CustomerReservationFamily | "table",
  fields: Readonly<Record<string, unknown>>
) => {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) query.set(key, String(value));
  }
  return `/book/${family}?${query.toString()}` as const;
};

const decodeQuery = Schema.decodeUnknownOption(
  Schema.Struct({
    ...CustomerBookingSelectionQuery.fields,
    date: Schema.optionalKey(CustomerPlainDate),
    dayCount: Schema.optionalKey(
      Schema.FiniteFromString.pipe(
        Schema.decodeTo(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
      )
    ),
  }).check(
    // Without a date, only a family's own choice makes it a selection.
    Schema.makeFilter(
      ({ date, tier, duration, dayCount }) =>
        date !== undefined ||
        tier !== undefined ||
        duration !== undefined ||
        dayCount !== undefined
    )
  )
);

const single = (value: string | ReadonlyArray<string> | undefined) =>
  typeof value === "string" ? value : undefined;

const decodeTeamTableSelection = Schema.decodeUnknownOption(
  CustomerTeamTableSelection
);
const decodePragueDate = Schema.decodeUnknownOption(CustomerPlainDate);

const seatsParamOf = (params: RouteParams) => {
  const seats = single(params.seats);
  return seats !== undefined && /^\d+$/.test(seats) ? Number(seats) : undefined;
};

const decodeTeamTableSeats = Schema.decodeUnknownOption(
  CustomerTeamTableSelection.fields.seats
);

/** The seats the Team Table screen was opened with, with or without a slot. */
export const teamTableSeatsPreselectionOf = (params: RouteParams) =>
  decodeTeamTableSeats(seatsParamOf(params));

export const teamTablePreselectionOf = (params: RouteParams) =>
  decodeTeamTableSelection({
    family: "table",
    date: single(params.date),
    seats: seatsParamOf(params),
    startTime: single(params.startTime),
    endTime: single(params.endTime),
  });

export const bookingDatePreselectionOf = (
  params: RouteParams
): Option.Option<PragueDate> => decodePragueDate(single(params.date));

/**
 * The selection a family screen was opened with; none without one, or when
 * the route params don't name a selection of that family, so the screen
 * starts empty.
 */
export const bookingPreselectionOf = (
  family: CustomerReservationFamily,
  params: RouteParams
): Option.Option<BookingPreselection> => {
  const fields = Object.fromEntries(
    Object.entries(params).flatMap(([key, value]) => {
      const text = single(value);
      return text === undefined || key === "restart" || key === "earlySetup"
        ? []
        : [[key, text]];
    })
  );
  const earlySetup = single(params.earlySetup);
  return Option.map(
    decodeQuery({ ...fields, family }),
    ({ coffee, ...selection }): BookingPreselection => ({
      selection: {
        ...selection,
        ...(coffee === undefined ? {} : { coffee: coffee === "true" }),
      },
      ...(earlySetup === "true" || earlySetup === "false"
        ? { earlySetup: earlySetup === "true" }
        : {}),
    })
  );
};

/**
 * Tells preselections apart, early setup and visit included; empty when the
 * screen opened without one.
 */
export const bookingPreselectionKey = (
  preselection: Option.Option<BookingPreselection>
) =>
  Option.match(preselection, {
    onNone: () => "",
    onSome: ({ selection, earlySetup, visit }) =>
      JSON.stringify([selection, earlySetup ?? null, visit ?? null]),
  });
