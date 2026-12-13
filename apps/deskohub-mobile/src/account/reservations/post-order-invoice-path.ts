import { isAppLocale } from "../../i18n/app-locale";

/** Accept only the invoice capability path issued by the customer API. */
export const postOrderInvoiceSiteUrl = (
  path: string,
  origin: string,
  expectedOrderId: string,
  expectedLocale: string
) => {
  if (!path.startsWith("/") || path.startsWith("//")) return undefined;

  try {
    const workspaceOrigin = new URL(origin).origin;
    const url = new URL(path, workspaceOrigin);
    const segments = url.pathname.split("/");
    const [, locale, reservation, invoice, orderId] = segments;
    const accessTokens = url.searchParams.getAll("accessToken");
    if (
      url.origin !== workspaceOrigin ||
      segments.length !== 5 ||
      !isAppLocale(locale) ||
      locale !== expectedLocale ||
      reservation !== "reservation" ||
      invoice !== "invoice" ||
      !orderId ||
      decodeURIComponent(orderId) !== expectedOrderId ||
      url.hash ||
      url.searchParams.size !== 1 ||
      accessTokens.length !== 1 ||
      !accessTokens[0]
    ) {
      return undefined;
    }
    return url.href;
  } catch {
    return undefined;
  }
};
