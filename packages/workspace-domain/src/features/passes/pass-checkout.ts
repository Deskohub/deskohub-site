import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import type { Money } from "../../shared/money/money";
import type { OrderId } from "../order/order";
import { entryPackCheckoutPath } from "./routes";

export { getPassPurchaseStatusPath } from "./routes";
export { unlimitedCheckoutPredecessorLimit } from "./unlimited-pass-checkout";

export const getEntryPackPayPath = (
  locale: SupportedLocale,
  orderId: OrderId
) => {
  const query = new URLSearchParams({ order: orderId, step: "pay" });
  return `/${locale}${entryPackCheckoutPath}?${query}`;
};

const withdrawalStatuses = [
  "paid",
  "cancelled",
  "refund_required",
  "refunded",
  "partially_refunded",
] as const;

/** A recorded withdrawal remains visible after the offer period and release have ended. */
export const isPassWithdrawalStatus = <T extends { readonly status: string }>(
  purchase: T
): purchase is T & { readonly status: (typeof withdrawalStatuses)[number] } =>
  withdrawalStatuses.some((status) => purchase.status === status);

export const passCheckoutHandoffTokenMaxLength = 1024;

export type EntryPackCheckoutPrice = {
  readonly fingerprint: string;
  readonly subtotal: Money;
  readonly total: Money;
  readonly coffeePrice?: Money;
  readonly appliedDiscountCode?: string;
  /** A code the replaced order carried that this price doesn't include. */
  readonly unappliedDiscountCode?: {
    readonly code: string;
    readonly reason: "not-checked" | "unavailable";
  };
  readonly discounts: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly amount: Money;
  }>;
};
