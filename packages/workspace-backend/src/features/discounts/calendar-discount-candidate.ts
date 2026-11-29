import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import type { WorkspaceProductIdentity } from "@deskohub/workspace-domain/features/checkout/product-identity";
import { discountLabelFor } from "@deskohub/workspace-domain/features/discounts/discount-label";
import { workspaceProductTargetMatches } from "@deskohub/workspace-domain/features/discounts/product-target";
import { staffLocale } from "@deskohub/workspace-domain/shared/staff-locale";
import type { ResolvedCalendarSale } from "./calendar-discount-source";
import { calendarSaleAppliesToBooking } from "./calendar-sale";
import { deriveOpaqueDiscountId } from "./opaque-discount-id";
import type { DiscountCandidate } from "./provider";

const providerNamespace = "google-calendar-sales";
export const toEligibleCalendarCandidates = (input: {
  readonly bookedAt: Temporal.Instant;
  readonly lastServiceDate: string;
  readonly locale: SupportedLocale;
  readonly product: WorkspaceProductIdentity;
  readonly sales: readonly ResolvedCalendarSale[];
}) =>
  input.sales
    .filter(({ sale }) =>
      calendarSaleAppliesToBooking({
        sale,
        bookedAt: input.bookedAt,
        lastServiceDate: input.lastServiceDate,
      })
    )
    .filter(({ definition }) =>
      definition.products.some((product) =>
        workspaceProductTargetMatches(product, input.product)
      )
    )
    .map((resolvedSale) =>
      toCalendarDiscountCandidate({
        locale: input.locale,
        resolvedSale,
      })
    )
    .toSorted((left, right) =>
      left.discount.id.localeCompare(right.discount.id)
    );

export const toCalendarDiscountCandidate = (input: {
  readonly locale: SupportedLocale;
  readonly resolvedSale: ResolvedCalendarSale;
}): DiscountCandidate => ({
  discount: {
    id: deriveOpaqueDiscountId({
      providerNamespace,
      providerReference: input.resolvedSale.sale.occurrenceReference,
    }),
    label: discountLabelFor(input.resolvedSale.definition.labels, input.locale),
    staffLabel: discountLabelFor(
      input.resolvedSale.definition.labels,
      staffLocale
    ),
    adjustment: input.resolvedSale.definition.adjustment,
    expiresAt: input.resolvedSale.sale.expiresAt,
    countdownStartsAt: input.resolvedSale.sale.countdownStartsAt,
  },
  provenance: {
    providerNamespace,
    providerReference: input.resolvedSale.sale.occurrenceReference,
    details: {
      calendarId: input.resolvedSale.sale.calendarId,
      eventReference: input.resolvedSale.sale.eventReference,
      occurrenceDate: input.resolvedSale.sale.occurrenceDate,
      storedDiscountId: input.resolvedSale.definition.id,
    },
  },
});
