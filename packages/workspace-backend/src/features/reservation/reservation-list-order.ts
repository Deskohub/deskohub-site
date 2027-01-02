/**
 * Puts a customer's reservation lists in the order every client shows them:
 * the current ones soonest first, so the next visit leads, and the past ones
 * latest first. One whose start can't be read comes last in its list.
 */
export const orderReservationLists = <Reservation>(
  lists: {
    readonly current: readonly Reservation[];
    readonly past: readonly Reservation[];
  },
  startOf: (reservation: Reservation) => Temporal.Instant | null | undefined
) => {
  const byStart =
    (direction: 1 | -1) => (left: Reservation, right: Reservation) => {
      const leftStart = startOf(left);
      const rightStart = startOf(right);
      if (!(leftStart && rightStart))
        return Number(!leftStart) - Number(!rightStart);
      return direction * Temporal.Instant.compare(leftStart, rightStart);
    };
  return {
    current: lists.current.toSorted(byStart(1)),
    past: lists.past.toSorted(byStart(-1)),
  };
};
