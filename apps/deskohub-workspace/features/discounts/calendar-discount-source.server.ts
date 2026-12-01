import "server-only";

import {
  type CalendarSalesSourceResult,
  loadCalendarSalesSource,
} from "@deskohub/workspace-backend/features/discounts/calendar-discount-source";

export {
  type CalendarSalesSourceResult,
  loadCalendarSalesSource,
} from "@deskohub/workspace-backend/features/discounts/calendar-discount-source";

import { workspaceCacheTags } from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  CalendarResourceConfig,
  CalendarResourceConfigLive,
} from "@/shared/backend/config/calendar-resource.config";
import { WorkspaceGoogleCalendarLayer } from "@/shared/backend/config/google-calendar.config";
import { readSharedSnapshot } from "@/shared/backend/shared-snapshot";
import { remoteReservationReads } from "@/shared/rpc/reservation-reads-backend";
import { ReservationReadsBackendLive } from "@/shared/rpc/reservation-reads-transport.server";
import { DiscountDefinitionRepository } from "./discount-definition.repository";

export const calendarDiscountSourceTag = workspaceCacheTags.calendarDiscounts;

const CalendarDiscountSourceLive = Layer.mergeAll(
  CalendarResourceConfigLive,
  WorkspaceGoogleCalendarLayer,
  DiscountDefinitionRepository.Default.pipe(
    Layer.provide(WorkspaceDatabase.Default)
  )
);

export async function loadCalendarDiscountSource(
  bookingDate: string
): Promise<CalendarSalesSourceResult> {
  "use cache: remote";

  // A partial source or a failed load, including a runner that never
  // starts, is never shared, so the next request retries it.
  return await readSharedSnapshot(
    "discounts.calendar-source.load",
    Effect.gen(function* () {
      const remote = yield* remoteReservationReads;
      if (Option.isSome(remote)) {
        return yield* remote.value.calendarDiscounts(bookingDate);
      }
      return yield* Effect.flatMap(
        CalendarResourceConfig,
        ({ salesCalendarId }) =>
          loadCalendarSalesSource({
            calendarId: salesCalendarId,
            bookingDate,
          })
      ).pipe(Effect.provide(CalendarDiscountSourceLive));
    }).pipe(Effect.provide(ReservationReadsBackendLive)),
    {
      complete: {
        lifetime: "advertisedPricingSources",
        tags: [calendarDiscountSourceTag],
      },
      incomplete: {
        when: (source) => !source.complete,
        lifetime: { expire: 0 },
      },
    }
  );
}
