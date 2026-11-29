import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";

import {
  type CalendarSalesSourceResult,
  CalendarSalesSourceSchema,
  loadCalendarSalesSource,
} from "@deskohub/workspace-backend/features/discounts/calendar-discount-source";

export {
  type CalendarSalesSourceInput,
  type CalendarSalesSourceResult,
  loadCalendarSalesSource,
  type ResolvedCalendarSale,
} from "@deskohub/workspace-backend/features/discounts/calendar-discount-source";

import { workspaceCacheTags } from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  CalendarResourceConfig,
  CalendarResourceConfigLive,
} from "@/shared/backend/config/calendar-resource.config";
import { WorkspaceGoogleCalendarLayer } from "@/shared/backend/config/google-calendar.config";
import { readSharedSnapshot } from "@/shared/backend/shared-snapshot";
import { reservationReadsBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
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
      const { transport, preview } = yield* reservationReadsBackend;
      if (transport === "local") {
        return yield* Effect.flatMap(
          CalendarResourceConfig,
          ({ salesCalendarId }) =>
            loadCalendarSalesSource({
              calendarId: salesCalendarId,
              bookingDate,
            })
        ).pipe(Effect.provide(CalendarDiscountSourceLive));
      }
      const source = yield* withWorkspaceRpcClient(
        RequestCaller.public(baseLocale),
        preview,
        (client) => client.calendarDiscounts({ bookingDate })
      );
      return yield* Schema.decodeUnknownEffect(CalendarSalesSourceSchema)(
        source
      );
    }),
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
