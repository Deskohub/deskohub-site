import "server-only";

import { discountMutationChangesCalendarSource } from "@deskohub/workspace-backend/features/discounts/admin/discount-mutation-staleness";
import { Data, Effect } from "effect";
import { revalidateTag } from "next/cache";
import { after } from "next/server";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import {
  calendarDiscountSourceTag,
  loadCalendarDiscountSource,
} from "../calendar-discount-source.server";
import type { DiscountAdminMutation } from "./contracts";

class CalendarDiscountSourceMaintenanceError extends Data.TaggedError(
  "CalendarDiscountSourceMaintenanceError"
)<{
  readonly cause: unknown;
}> {}

/**
 * Expires the cached calendar discount source and schedules priming today's
 * and tomorrow's after the response, for a mutation that changed the source.
 * It throws when Next.js refuses, so call it from the request's own async
 * context: under another request's work store, tag invalidation throws while
 * that request renders. The discount operation port declares it as the
 * mutation's refresh, which each adapter starts once the result is known.
 */
export const startCalendarDiscountSourceRefresh = (
  input: DiscountAdminMutation
) => {
  if (!discountMutationChangesCalendarSource(input)) return;
  revalidateTag(calendarDiscountSourceTag, { expire: 0 });
  // A cache fill runs outside the installed request and would use the host's providers.
  if (currentPreviewFrontendRequest() !== undefined) return;
  after(() =>
    primeCurrentCalendarDiscountSources().pipe(
      runWorkspaceEffect("discounts.calendar-source.prime")
    )
  );
};

const primeCurrentCalendarDiscountSources = Effect.fn(
  "DiscountAdministration.primeCalendarSources"
)(() => {
  const today = getCurrentWorkspaceDate();
  const dates = [today, today.add({ days: 1 })].map((date) => date.toString());

  return Effect.forEach(
    dates,
    (bookingDate) =>
      Effect.tryPromise({
        try: () => loadCalendarDiscountSource(bookingDate),
        catch: (cause) => new CalendarDiscountSourceMaintenanceError({ cause }),
      }).pipe(
        Effect.tap((source) =>
          Effect.logWarning("Calendar discount cache prime was incomplete", {
            bookingDate,
          }).pipe(Effect.when(Effect.succeed(!source.complete)))
        ),
        Effect.catch((cause) =>
          Effect.logWarning("Calendar discount cache prime failed", {
            cause,
            bookingDate,
          })
        )
      ),
    { concurrency: "unbounded", discard: true }
  );
});
