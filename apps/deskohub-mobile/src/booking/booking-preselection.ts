import {
  type CustomerBookedSelection,
  CustomerBookingSelectionQuery,
  CustomerPlainDate,
  type CustomerReservationFamily,
  CustomerTeamTableSelection,
} from "@deskohub/workspace-customer-api";
import { Option, Schema } from "effect";
import type { PragueDate } from "./selection/prague-date";

type RouteParams = Readonly<
  Record<string, string | ReadonlyArray<string> | undefined>
>;

/**
 * The family screen's route opened on a booked selection ("Book again"):
 * the selection's fields as the customer API's selection query carries them,
 * the family in the path, and early setup beside them.
 */
export const bookAgainHref = ({
  selection: { family, ...fields },
  earlySetup,
}: CustomerBookedSelection) => selectionHref(family, { ...fields, earlySetup });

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

const decodeQuery = Schema.decodeUnknownOption(CustomerBookingSelectionQuery);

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
): Option.Option<CustomerBookedSelection> => {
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
    ({ coffee, ...selection }): CustomerBookedSelection => ({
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
 * Tells preselections apart, early setup included; empty when the screen
 * opened without one.
 */
export const bookingPreselectionKey = (
  preselection: Option.Option<CustomerBookedSelection>
) =>
  Option.match(preselection, {
    onNone: () => "",
    onSome: ({ selection, earlySetup }) =>
      JSON.stringify([selection, earlySetup ?? null]),
  });
