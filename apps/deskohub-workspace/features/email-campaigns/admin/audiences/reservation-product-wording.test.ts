import { expect, test } from "bun:test";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import {
  getWorkspaceMeetingRoomProductTitle,
  getWorkspaceOfficeProductTitle,
} from "@/features/checkout/product-catalog.i18n";
import { reservationProductFamilyLabel } from "./reservation-product-wording";

test("audiences name single-product families as the product catalog does", () => {
  for (const locale of supportedLocales) {
    expect(reservationProductFamilyLabel("meeting-room", locale)).toBe(
      getWorkspaceMeetingRoomProductTitle(locale)
    );
    expect(reservationProductFamilyLabel("office", locale)).toBe(
      getWorkspaceOfficeProductTitle(locale)
    );
  }
});
