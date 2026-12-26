import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { getWorkspaceAvailabilityRange } from "@deskohub/workspace-domain/features/reservation/workspace-availability";
import {
  currentInstant,
  type PlainDate,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect } from "effect";
import {
  getBookableUnlimitedStartMatrix,
  unlimitedStartRangeMaxDays,
} from "./unlimited-pass-capacity";
import { findUnfinishedUnlimitedDrafts } from "./unlimited-pass-drafts";

export const readUnlimitedPassStartDates = Effect.fn(
  "passes.readUnlimitedStartDates"
)(function* (input: {
  readonly startsOn?: PlainDate;
  readonly buyerAccountId?: CustomerAccountId;
}) {
  const today = getCurrentWorkspaceDate(yield* currentInstant);
  const lastStartDate = Temporal.PlainDate.from(
    getWorkspaceAvailabilityRange(today.toString()).to
  );
  const requested = input.startsOn && Temporal.PlainDate.from(input.startsOn);
  const startsOn =
    requested && Temporal.PlainDate.compare(requested, today) > 0
      ? requested
      : today;
  if (Temporal.PlainDate.compare(startsOn, lastStartDate) > 0) {
    return { status: "unavailable" as const };
  }
  const rangeEnd = startsOn.add({ days: unlimitedStartRangeMaxDays });
  const endsBefore =
    Temporal.PlainDate.compare(rangeEnd, lastStartDate) > 0
      ? lastStartDate.add({ days: 1 })
      : rangeEnd;
  // Starting a purchase retires these, so the places they hold are free to them.
  const drafts = input.buyerAccountId
    ? yield* findUnfinishedUnlimitedDrafts(input.buyerAccountId)
    : [];
  const matrix = yield* getBookableUnlimitedStartMatrix({
    startsOn,
    endsBefore,
    supersededOrderIds: new Set(drafts.map(({ id }) => id)),
  });
  const toDates = (dates: readonly Temporal.PlainDate[]) =>
    dates.map((date) => plainDateStringSchema.make(date.toString()));
  const workstation = matrix["reserved-desk-workstation"];
  return {
    status: "ready" as const,
    today: plainDateStringSchema.make(today.toString()),
    lastStartDate: plainDateStringSchema.make(
      endsBefore.subtract({ days: 1 }).toString()
    ),
    starts: {
      "open-space": toDates(matrix["open-space"]),
      "reserved-desk": toDates(matrix["reserved-desk"]),
      "reserved-desk-workstation": {
        "2x27-qhd": toDates(workstation["2x27-qhd"]),
        "2x32-qhd": toDates(workstation["2x32-qhd"]),
        "2x27-4k": toDates(workstation["2x27-4k"]),
        "2x32-4k": toDates(workstation["2x32-4k"]),
      },
    },
  };
});
