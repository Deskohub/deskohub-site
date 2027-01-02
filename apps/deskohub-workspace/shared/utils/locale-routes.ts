import type { localeRouteSegment } from "@deskohub/i18n/locale-routing";
import { isLegalDocumentKey } from "@deskohub/workspace-domain/features/legal/legal-document-path";
import { Struct } from "effect";
import type { AppPageRoute, AppRouteHandlerRoute } from "./app-routes";
import { routeTemplateMatcher } from "./route-template";

type LocaleRoute<Route extends string> = Exclude<
  Extract<Route, `${typeof localeRouteSegment}${string}`>,
  | `${typeof localeRouteSegment}/[...not-found]`
  | `${typeof localeRouteSegment}/admin`
  | `${typeof localeRouteSegment}/admin/${string}`
>;

// Next generates the app routes from the app directory, so typecheck fails
// until a new page or route handler is listed here and once a listed one is
// gone. The administration and the not-found catch-all are left out.
const localePageRoutes = {
  "/[locale]": true,
  "/[locale]/account": true,
  "/[locale]/account/[section]": true,
  "/[locale]/account/deleted": true,
  "/[locale]/account/legal": true,
  "/[locale]/ai-assistants": true,
  "/[locale]/android": true,
  "/[locale]/auth/callback": true,
  "/[locale]/auth/connect": true,
  "/[locale]/auth/consent": true,
  "/[locale]/auth/sign-in": true,
  "/[locale]/auth/verify": true,
  "/[locale]/checkout-status-preview": true,
  "/[locale]/checkout/pay": true,
  "/[locale]/contact": true,
  "/[locale]/cookie-policy": true,
  "/[locale]/coworking": true,
  "/[locale]/cookie-settings": true,
  "/[locale]/developers": true,
  "/[locale]/dotypos-tables": true,
  "/[locale]/email-preview/contact-business": true,
  "/[locale]/email-preview/contact-confirmation": true,
  "/[locale]/email-preview/customer-reservation": true,
  "/[locale]/email-preview/reservation-author": true,
  "/[locale]/email-preview/reservation-notification": true,
  "/[locale]/faq": true,
  "/[locale]/gallery": true,
  "/[locale]/in-app/[document]": true,
  "/[locale]/link-problem/[kind]": true,
  "/[locale]/logo": true,
  "/[locale]/map-preview": true,
  "/[locale]/marketing-communications": true,
  "/[locale]/meeting-room": true,
  "/[locale]/operating-rules": true,
  "/[locale]/passes/entry-pack": true,
  "/[locale]/passes/unlimited": true,
  "/[locale]/post-order-invoice-preview": true,
  "/[locale]/pricing": true,
  "/[locale]/privacy-policy": true,
  "/[locale]/reservation-access-preview": true,
  "/[locale]/reservation/access/[orderId]": true,
  "/[locale]/reservation/cowork": true,
  "/[locale]/reservation/invoice/[orderId]": true,
  "/[locale]/reservation/meeting-room": true,
  "/[locale]/reservation/office": true,
  "/[locale]/reservation/table": true,
  "/[locale]/reservation/payment-disabled/[orderId]": true,
  "/[locale]/reservation/status/[orderId]": true,
  "/[locale]/route-error-preview": true,
  "/[locale]/team": true,
  "/[locale]/terms-and-conditions": true,
  "/[locale]/ttrpg-room": true,
} as const satisfies Record<LocaleRoute<AppPageRoute>, true>;

const localeRouteHandlers = {
  "/[locale]/account/billing/cards/cancel/[orderId]": true,
  "/[locale]/account/billing/cards/return/[orderId]": true,
  "/[locale]/account/data-export": true,
  "/[locale]/account/invoices/[invoiceId]/corrective-document": true,
  "/[locale]/account/invoices/[invoiceId]/credit-notes/[creditNoteId]/pdf": true,
  "/[locale]/account/invoices/[invoiceId]/pdf": true,
  "/[locale]/account/invoices/export": true,
  "/[locale]/auth/app-google-return": true,
  "/[locale]/checkout/pay/return/[orderId]": true,
  "/[locale]/link-unavailable/[reason]": true,
  "/[locale]/marketing-preferences/access": true,
} as const satisfies Record<LocaleRoute<AppRouteHandlerRoute>, true>;

/**
 * The page template, such as `/[locale]/reservation/status/[orderId]`, that
 * renders a localized pathname outside the administration, or `undefined`
 * when only the not-found catch-all would.
 */
export const matchLocalePageRoute = routeTemplateMatcher(
  Struct.keys(localePageRoutes)
);

const matchLocaleRouteHandler = routeTemplateMatcher(
  Struct.keys(localeRouteHandlers)
);

// Next decodes a segment before the page reads it.
const decodeSegment = (segment: string) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

// A page whose route matches but which rejects its parameter answers with
// the not-found page too.
const rejectsPageParameter = (
  route: ReturnType<typeof matchLocalePageRoute>,
  pathname: string
) =>
  route === "/[locale]/in-app/[document]" &&
  !isLegalDocumentKey(decodeSegment(pathname.split("/").at(-1) ?? ""));

/**
 * Whether a localized pathname outside the administration answers with the
 * not-found page: no page or route handler serves it, or the page it matches
 * rejects its parameter.
 */
export const isUnmatchedLocalePath = (pathname: string) => {
  const pageRoute = matchLocalePageRoute(pathname);
  return pageRoute === undefined
    ? matchLocaleRouteHandler(pathname) === undefined
    : rejectsPageParameter(pageRoute, pathname);
};
