"use client";

import { Percent } from "lucide-react";
import type { CheckoutSummaryDiscount } from "@/features/checkout/checkout-summary";
import { CheckoutSummaryDiscountDetails } from "@/features/checkout/components/checkout-summary-discount-details";
import { formatDiscountReduction } from "@/features/checkout/format-discount-adjustment";
import type { Locale } from "@/features/i18n";

export function ReservationFormSale({
  discounts,
  locale,
  productLabel,
}: {
  readonly discounts: readonly CheckoutSummaryDiscount[];
  readonly locale: Locale;
  readonly productLabel: string;
}) {
  return (
    <div
      className="relative z-20 flex items-center gap-2 border-b border-sale-border/60 bg-sale-surface px-6 py-3 text-sm font-semibold leading-5 text-sale-ink"
      data-reservation-sale-banner
    >
      <Percent aria-hidden="true" className="size-4 shrink-0" />
      <span className="flex min-w-0 flex-1 flex-wrap gap-x-2 gap-y-0.5">
        {discounts.map(({ discount }) => (
          <span key={discount.id} data-reservation-sale-discount={discount.id}>
            {discount.label}{" "}
            <span
              className="whitespace-nowrap font-bold tabular-nums text-sunset-yellow-ink"
              data-reservation-sale-discount-value
            >
              {formatDiscountReduction(discount.adjustment, locale)}
            </span>
          </span>
        ))}
      </span>
      <CheckoutSummaryDiscountDetails
        discounts={discounts}
        locale={locale}
        productLabel={productLabel}
      />
    </div>
  );
}
