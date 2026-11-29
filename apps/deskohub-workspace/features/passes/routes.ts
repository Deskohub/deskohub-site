import {
  entryPackCheckoutPath,
  unlimitedPassCheckoutPath,
} from "@deskohub/workspace-domain/features/passes/pass-checkout";
import type { Locale } from "@/features/i18n";
import type { OrderId } from "@/features/order";
import {
  getCoworkReservationPath,
  reservationAccessPath,
  reservationStatusPath,
} from "@/features/reservation/routes";

export { getPassPurchaseStatusPath } from "@deskohub/workspace-domain/features/passes/pass-checkout";
export { entryPackCheckoutPath, unlimitedPassCheckoutPath };

export const getEntryPackBookingPath = (locale: Locale, passId: OrderId) =>
  `${getCoworkReservationPath(locale)}?${new URLSearchParams({ pass: passId })}`;

export const withPassCheckoutHandoff = (path: string, token: string) =>
  `${path}${path.includes("?") ? "&" : "?"}${new URLSearchParams({ handoff: token })}`;

export const getPassCheckoutHandoffPath = (
  locale: Locale,
  kind: "entry-pack" | "unlimited",
  token: string
) => {
  const path =
    kind === "entry-pack" ? entryPackCheckoutPath : unlimitedPassCheckoutPath;
  return withPassCheckoutHandoff(`/${locale}${path}?step=details`, token);
};

export const getUnlimitedRenewalPath = (
  locale: Locale,
  orderId: OrderId,
  autoRenew?: boolean
) => {
  const query = new URLSearchParams({
    renew: orderId,
    ...(autoRenew && { autoRenew: "true" }),
  });
  return `/${locale}${unlimitedPassCheckoutPath}?${query}`;
};

export const getUnlimitedAccessPath = (locale: Locale, orderId: OrderId) =>
  `/${locale}${reservationAccessPath}/${encodeURIComponent(orderId)}`;
