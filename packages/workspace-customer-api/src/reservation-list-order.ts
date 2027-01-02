/** What places a reservation in a list. The times are ISO 8601 instants. */
export interface ReservationPlace {
  readonly id: string;
  readonly startsAt: string | null | undefined;
  readonly endsAt: string | null | undefined;
}

// A time that can't be read comes last in either direction.
const compareTimes = (
  left: string | null | undefined,
  right: string | null | undefined,
  direction: 1 | -1
) => {
  const from = Date.parse(left ?? "");
  const to = Date.parse(right ?? "");
  if (Number.isNaN(from) || Number.isNaN(to))
    return Number(Number.isNaN(from)) - Number(Number.isNaN(to));
  return direction * (from - to);
};

const compareIds = (left: string, right: string) => {
  if (left === right) return 0;
  return left < right ? -1 : 1;
};

/**
 * Puts a customer's reservation lists in the order the server and every client
 * show them. What places a reservation is when it starts, whatever its kind or
 * length: the current ones come soonest first, so the next visit leads, and
 * the past ones latest first. Reservations that start together go by their end
 * in the same direction, then by id, so the order never depends on how they
 * arrived. One whose start can't be read comes last in its list.
 */
export const orderReservationLists = <Reservation>(
  lists: {
    readonly current: readonly Reservation[];
    readonly past: readonly Reservation[];
  },
  placeOf: (reservation: Reservation) => ReservationPlace
) => {
  const ordered = (
    reservations: readonly Reservation[],
    direction: 1 | -1
  ): Reservation[] =>
    [...reservations].sort((one, other) => {
      const left = placeOf(one);
      const right = placeOf(other);
      return (
        compareTimes(left.startsAt, right.startsAt, direction) ||
        compareTimes(left.endsAt, right.endsAt, direction) ||
        compareIds(left.id, right.id)
      );
    });
  return { current: ordered(lists.current, 1), past: ordered(lists.past, -1) };
};
