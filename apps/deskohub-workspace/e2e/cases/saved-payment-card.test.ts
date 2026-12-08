import { describe, expect, test } from "bun:test";
import { isSavedCardBillingUrl } from "./saved-payment-card";

describe("isSavedCardBillingUrl", () => {
  const baseUrl = "https://preview.workspace.deskohub.cz";

  test("matches the en-US account billing URL with or without cardFlow", () => {
    expect(
      isSavedCardBillingUrl(
        "https://preview.workspace.deskohub.cz/en-US/account/billing",
        baseUrl
      )
    ).toBe(true);
    expect(
      isSavedCardBillingUrl(
        "https://preview.workspace.deskohub.cz/en-US/account/billing?cardFlow=confirmed",
        baseUrl
      )
    ).toBe(true);
  });

  test("rejects Nexi origins, return intermediate routes, and other account paths", () => {
    expect(
      isSavedCardBillingUrl(
        "https://xpaysandbox.nexigroup.com/hpp/nexi/payment",
        baseUrl
      )
    ).toBe(false);
    expect(
      isSavedCardBillingUrl(
        "https://preview.workspace.deskohub.cz/en-US/account/billing/cards/return/order-1",
        baseUrl
      )
    ).toBe(false);
    expect(
      isSavedCardBillingUrl(
        "https://preview.workspace.deskohub.cz/en-US/account/profile",
        baseUrl
      )
    ).toBe(false);
    expect(isSavedCardBillingUrl("not-a-url", baseUrl)).toBe(false);
  });
});
