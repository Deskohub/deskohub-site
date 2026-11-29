import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import type { Money } from "../../shared/money/money";
import type { OrderId } from "../order/order";

export const entryPackCheckoutPath = "/passes/entry-pack";
export const unlimitedPassCheckoutPath = "/passes/unlimited";

/** The status page every pass purchase answers with once payment starts. */
export const getPassPurchaseStatusPath = (
  locale: SupportedLocale,
  orderId: OrderId
) => `/${locale}/reservation/status/${orderId}`;

export const getEntryPackPayPath = (
  locale: SupportedLocale,
  orderId: OrderId
) => {
  const query = new URLSearchParams({ order: orderId, step: "pay" });
  return `/${locale}${entryPackCheckoutPath}?${query}`;
};

export const passCheckoutHandoffTokenMaxLength = 1024;

/** How many unpaid Unlimited orders one checkout link may replace. */
export const unlimitedCheckoutPredecessorLimit = 8;

export type EntryPackCheckoutPrice = {
  readonly fingerprint: string;
  readonly subtotal: Money;
  readonly total: Money;
  readonly coffeePrice?: Money;
  readonly appliedDiscountCode?: string;
  readonly discounts: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly amount: Money;
  }>;
};
