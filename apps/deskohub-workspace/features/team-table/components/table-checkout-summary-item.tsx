import type { CheckoutSummaryOrderItem } from "@/features/checkout/checkout-summary";
import { CheckoutSummaryDiscountDetails } from "@/features/checkout/components/checkout-summary-discount-details";
import { CheckoutSummaryLine } from "@/features/checkout/components/checkout-summary-line";
import { getWorkspaceTableProductTitle } from "@/features/checkout/product-catalog.i18n";
import { type Locale, m } from "@/features/i18n";
import { moneyWithValue } from "@/shared/money/money";
import { formatTeamTableDuration } from "../team-table-duration";
import {
  getTableHourlyBreakdown,
  type TableHourlyBreakdown,
} from "../team-table-hourly-price";

type TableCheckoutSummaryItemData = Extract<
  CheckoutSummaryOrderItem,
  { readonly product: { readonly kind: "table" } }
>;

export function TableCheckoutSummaryItem({
  changed,
  item,
  locale,
}: {
  readonly changed?: boolean;
  readonly item: TableCheckoutSummaryItemData;
  readonly locale: Locale;
}) {
  return (
    <>
      {item.usageAmount.value === 0 ? (
        <CheckoutSummaryLine
          amount={item.baseAmount}
          changed={changed}
          label={m.reservationTableBookingLine({}, { locale })}
          locale={locale}
        />
      ) : (
        <TableHourlyBreakdownSummaryLines
          breakdown={getTableHourlyBreakdown({
            baseAmount: item.baseAmount,
            usageAmount: item.usageAmount,
            durationMinutes: item.product.durationMinutes,
          })}
          changed={changed}
          locale={locale}
        />
      )}
      {item.originalAmount && item.discounts ? (
        <CheckoutSummaryLine
          amount={moneyWithValue(
            item.amount.value - item.originalAmount.value,
            item.amount
          )}
          changed={changed}
          label={m.checkoutSummaryItemCustomerDiscount({}, { locale })}
          locale={locale}
        >
          <CheckoutSummaryDiscountDetails
            discounts={item.discounts}
            locale={locale}
            productLabel={getWorkspaceTableProductTitle(locale)}
          />
        </CheckoutSummaryLine>
      ) : null}
    </>
  );
}

function TableHourlyBreakdownSummaryLines({
  breakdown,
  changed,
  locale,
}: {
  readonly breakdown: TableHourlyBreakdown;
  readonly changed?: boolean;
  readonly locale: Locale;
}) {
  if (breakdown.kind === "under-hour") {
    return (
      <CheckoutSummaryLine
        amount={breakdown.amount}
        changed={changed}
        label={m.reservationTableShortBookingLine(
          { duration: formatTeamTableDuration(breakdown.minutes, locale) },
          { locale }
        )}
        detail={m.reservationTableShortBookingNote({}, { locale })}
        locale={locale}
      />
    );
  }
  return (
    <>
      <CheckoutSummaryLine
        amount={breakdown.firstHour}
        changed={changed}
        label={m.reservationTableFirstHourLine({}, { locale })}
        locale={locale}
      />
      {breakdown.additional && (
        <CheckoutSummaryLine
          amount={breakdown.additional.amount}
          changed={changed}
          label={m.reservationTableAdditionalTimeLine(
            {
              duration: formatTeamTableDuration(
                breakdown.additional.minutes,
                locale
              ),
            },
            { locale }
          )}
          locale={locale}
        />
      )}
    </>
  );
}
