import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { prefixPathnameWithLocale } from "@deskohub/i18n/pathname";
import type { DiscountAdminMutation } from "@deskohub/workspace-domain/features/discounts/admin/contracts";
import {
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer } from "effect";
import { QueuePublisher } from "../../../shared/backend/queue/queue-publisher";
import { enqueueCacheInvalidation } from "../../../shared/frontend-invalidation-queue";
import {
  discountMutationChangesCalendarSource,
  discountMutationStalePages,
} from "./discount-mutation-staleness";
import { DiscountMutationSettlement } from "./discount-operations.service";

const calendarDiscountSourceTag = workspaceCacheTag(
  workspaceCacheTags.calendarDiscounts
);

/** The tags and localized paths a discount mutation made stale. */
const staleCaches = (mutation: DiscountAdminMutation) => ({
  tags: discountMutationChangesCalendarSource(mutation)
    ? [calendarDiscountSourceTag]
    : [],
  paths: discountMutationStalePages(mutation).flatMap((page) =>
    supportedLocales.map((locale) => prefixPathnameWithLocale(page, locale))
  ),
});

/**
 * Discount mutation settlement for a runtime away from the Next app: publishes
 * what the mutation made stale to the cache-invalidation queue, which expires
 * the tags and revalidates the pages in the app. A failed publish is logged
 * and ignored, so it never changes the mutation's result.
 */
export const DiscountCacheInvalidationSettlement = Layer.effect(
  DiscountMutationSettlement,
  Effect.map(QueuePublisher, (publisher) => ({
    start: (mutation: DiscountAdminMutation) =>
      enqueueCacheInvalidation(staleCaches(mutation), crypto.randomUUID()).pipe(
        Effect.provideService(QueuePublisher, publisher),
        Effect.tapError((cause) =>
          Effect.logWarning("Discount cache invalidation enqueue failed", {
            cause,
          })
        ),
        Effect.ignore
      ),
  }))
);
