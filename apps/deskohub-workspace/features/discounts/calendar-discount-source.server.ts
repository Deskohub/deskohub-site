import "server-only";

import {
  type CalendarSalesSourceResult,
  calendarDiscountIds,
  loadCalendarDefinitions,
  loadCalendarSales,
  resolveCalendarSales,
} from "@deskohub/workspace-backend/features/discounts/calendar-discount-source";

export {
  type CalendarSalesSourceResult,
  loadCalendarSalesSource,
} from "@deskohub/workspace-backend/features/discounts/calendar-discount-source";

import type { StoredDiscountId } from "@deskohub/workspace-domain/features/discounts/persistence-contracts";
import { workspaceCacheTags } from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  CalendarResourceConfig,
  CalendarResourceConfigLive,
} from "@/shared/backend/config/calendar-resource.config";
import { WorkspaceGoogleCalendarLayer } from "@/shared/backend/config/google-calendar.config";
import {
  fromSharedSnapshot,
  readSharedSnapshot,
} from "@/shared/backend/shared-snapshot";
import { remoteReservationReads } from "@/shared/rpc/reservation-reads-backend";
import { ReservationReadsBackendLive } from "@/shared/rpc/reservation-reads-transport.server";
import { DiscountDefinitionRepository } from "./discount-definition.repository";

export const calendarDiscountSourceTag = workspaceCacheTags.calendarDiscounts;

const CalendarSalesLive = Layer.merge(
  CalendarResourceConfigLive,
  WorkspaceGoogleCalendarLayer
);
const CalendarDefinitionsLive = DiscountDefinitionRepository.Default.pipe(
  Layer.provide(WorkspaceDatabase.Default)
);

// Cache only the definitions Google referenced. Neither booking dates nor
// event times belong in this key, and a new ID must miss immediately.
async function readCalendarDefinitions(ids: readonly StoredDiscountId[]) {
  "use cache: remote";

  return readSharedSnapshot(
    "discounts.calendar-definitions.load",
    Effect.gen(function* () {
      const remote = yield* remoteReservationReads;
      return Option.isSome(remote)
        ? yield* remote.value.calendarDefinitions(ids)
        : yield* loadCalendarDefinitions(ids).pipe(
            Effect.provide(CalendarDefinitionsLive)
          );
    }).pipe(Effect.provide(ReservationReadsBackendLive)),
    {
      complete: {
        lifetime: { revalidate: 6 * 60 * 60, expire: 8 * 60 * 60 },
        tags: [calendarDiscountSourceTag],
      },
      incomplete: {
        when: (source) => {
          if (!source?.complete) return true;
          const returned = new Set(source.definitions.map(({ id }) => id));
          return ids.some((id) => !returned.has(id));
        },
        lifetime: { expire: 0 },
      },
    }
  );
}

const readCalendarSource = Effect.fnUntraced(function* (bookingDate: string) {
  const remote = yield* remoteReservationReads;
  const calendar = Option.isSome(remote)
    ? yield* remote.value.calendarSales(bookingDate)
    : yield* Effect.flatMap(CalendarResourceConfig, ({ salesCalendarId }) =>
        loadCalendarSales({ calendarId: salesCalendarId, bookingDate })
      ).pipe(Effect.provide(CalendarSalesLive));
  if (calendar) {
    if (!calendar.sales.length)
      return { sales: [], complete: calendar.complete };
    const ids = calendarDiscountIds(calendar.sales);
    const definitions = yield* fromSharedSnapshot({
      service: "CalendarDiscountSource",
      operation: "loadDefinitions",
      load: () => readCalendarDefinitions(ids),
    });
    if (definitions) return resolveCalendarSales(calendar, definitions);
  }

  // Either call can land on an older API during a rolling release. Only an
  // unsupported method yields null. Retry the entire read on the old method.
  return yield* Option.getOrThrow(remote).calendarDiscounts(bookingDate);
});

export async function loadCalendarDiscountSource(
  bookingDate: string
): Promise<CalendarSalesSourceResult> {
  "use cache: remote";

  // A partial source or a failed load, including a runner that never
  // starts, is never shared, so the next request retries it.
  return await readSharedSnapshot(
    "discounts.calendar-source.load",
    readCalendarSource(bookingDate).pipe(
      Effect.provide(ReservationReadsBackendLive)
    ),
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
