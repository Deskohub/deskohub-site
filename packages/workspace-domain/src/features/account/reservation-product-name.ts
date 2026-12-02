import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import type { WorkspaceCoworkProductTier } from "../checkout/product-catalog";
import {
  getWorkspaceMeetingRoomProductTitle,
  getWorkspaceOfficeProductTitle,
  getWorkspaceProductTierTitle,
  getWorkspaceTableProductTitle,
} from "../checkout/product-catalog.i18n";

/** The product a reservation in the account history books. */
export type CustomerReservationProduct =
  | { readonly kind: "cowork"; readonly tier: WorkspaceCoworkProductTier }
  | { readonly kind: "meeting-room" }
  | { readonly kind: "office" }
  | { readonly kind: "table" }
  | { readonly kind: "other" };

/**
 * The catalog name of what a reservation in the account history books, in
 * `locale`, and the history's own name for a product it can't tell.
 */
export const getReservationProductName = (
  product: CustomerReservationProduct,
  locale: Locale
) => {
  switch (product.kind) {
    case "cowork":
      return getWorkspaceProductTierTitle(product.tier, locale);
    case "meeting-room":
      return getWorkspaceMeetingRoomProductTitle(locale);
    case "office":
      return getWorkspaceOfficeProductTitle(locale);
    case "table":
      return getWorkspaceTableProductTitle(locale);
    case "other":
      return m.accountReservationOtherProduct({}, { locale });
  }
};
