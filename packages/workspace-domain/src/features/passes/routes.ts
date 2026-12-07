import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { OrderId } from "../order/order";
import {
  getCoworkReservationPath,
  reservationAccessPath,
  reservationStatusPath,
} from "../reservation/routes";

export const entryPackCheckoutPath = "/passes/entry-pack";
export const unlimitedPassCheckoutPath = "/passes/unlimited";

export const getEntryPackBookingPath = (locale: Locale, passId: OrderId) =>
  `${getCoworkReservationPath(locale)}?${new URLSearchParams({ pass: passId })}`;

export const getPassPurchaseStatusPath = (locale: Locale, orderId: OrderId) =>
  `/${locale}${reservationStatusPath}/${orderId}`;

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
