import type {
  DotyposCustomerId,
  DotyposReservation,
  DotyposTableId,
} from "@deskohub/dotypos";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { formatPassDayMarker } from "@deskohub/workspace-domain/features/passes/pass-day-marker";
import { holdsOpenSpaceDay } from "@deskohub/workspace-domain/features/reservation/open-space-hours";
import { Option } from "effect";
import { workspaceBookingSeatCount } from "../../checkout/backend/reservation/workspace-table-occupancy";
import { decodeBookedReservation } from "../../reservation/backend/booked-reservation";

type PassDayHold = {
  readonly passId: OrderId;
  readonly customerId: DotyposCustomerId;
  readonly day: {
    readonly tableId: DotyposTableId;
    readonly serviceDate: Temporal.PlainDate;
    readonly interval: { readonly startsAt: string; readonly endsAt: string };
  };
  readonly generation: string | null;
};

export const hasUnlimitedPassDayMarker = (
  record: Pick<DotyposReservation, "note">,
  passId: OrderId,
  serviceDate: Temporal.PlainDate,
  generation: string | null
) =>
  record.note
    ?.split("\n")
    .includes(formatPassDayMarker(passId, serviceDate, generation)) ?? false;

/** Matches the booking facts required when settling a marked attempt. */
export const matchesUnlimitedPassDayHold = (
  record: Pick<
    DotyposReservation,
    "_customerId" | "_tableId" | "note" | "startDate" | "endDate" | "seats"
  >,
  { passId, customerId, day, generation }: PassDayHold
) => {
  if (
    !hasUnlimitedPassDayMarker(record, passId, day.serviceDate, generation) ||
    record._customerId !== customerId ||
    record._tableId !== day.tableId
  ) {
    return false;
  }
  const booked = decodeBookedReservation(record);
  return (
    Option.exists(
      booked.seats,
      (seats) => seats === workspaceBookingSeatCount
    ) &&
    Option.exists(booked.interval, (interval) =>
      holdsOpenSpaceDay(
        {
          startsAt: Temporal.Instant.from(day.interval.startsAt),
          endsAt: Temporal.Instant.from(day.interval.endsAt),
        },
        interval
      )
    )
  );
};
