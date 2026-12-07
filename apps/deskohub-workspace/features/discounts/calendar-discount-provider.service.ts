import { CalendarDiscountProvider as Provider } from "@deskohub/workspace-backend/features/discounts/calendar-discount-provider.service";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CalendarResourceConfigLive } from "@/shared/backend/config/calendar-resource.config";
import { WorkspaceGoogleCalendarLayer } from "@/shared/backend/config/google-calendar.config";
import { loadCalendarDiscountSource } from "./calendar-discount-source.server";
import { DiscountDefinitionRepository } from "./discount-definition.repository";
import { DiscountProviderError } from "./errors";

export type { ICalendarDiscountProvider } from "@deskohub/workspace-backend/features/discounts/calendar-discount-provider.service";

export class CalendarDiscountProvider extends Provider {
  static Live = Provider.withDiscoverySource(({ bookingDate }) =>
    Effect.tryPromise({
      try: () => loadCalendarDiscountSource(bookingDate),
      catch: DiscountProviderError.fromCause({
        reason: "provider_failure",
        message: "Remote Calendar sales could not be loaded.",
      }),
    })
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceGoogleCalendarLayer,
        CalendarResourceConfigLive,
        DiscountDefinitionRepository.Default.pipe(
          Layer.provide(WorkspaceDatabase.Default)
        )
      )
    )
  );
}
