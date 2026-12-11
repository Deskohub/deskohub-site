import { describe, expect, test } from "bun:test";
import { isNexiHostedPaymentUrl } from "../checkout/nexi-hosted-page";
import { addRedaction, redact } from "../redaction";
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

describe("isNexiHostedPaymentUrl", () => {
  test("matches raw and redacted Nexi sandbox HPP URLs and rejects Workspace URLs", () => {
    const sandboxOrigin = "https://xpaysandbox.nexigroup.com";
    addRedaction(sandboxOrigin);

    expect(
      isNexiHostedPaymentUrl(`${sandboxOrigin}/hpp/nexi/session/card`)
    ).toBe(true);
    expect(
      isNexiHostedPaymentUrl(redact(`${sandboxOrigin}/hpp/nexi/session/card`))
    ).toBe(true);
    expect(
      isNexiHostedPaymentUrl(
        redact(`${sandboxOrigin}/phoenix-0.0/psp/api/v1/orders/hpp`)
      )
    ).toBe(true);
    expect(
      isNexiHostedPaymentUrl(
        "https://preview.workspace.deskohub.cz/en-US/account/billing"
      )
    ).toBe(false);
    expect(
      isNexiHostedPaymentUrl(
        "https://preview.workspace.deskohub.cz/en-US/account/billing/cards/return/order-1"
      )
    ).toBe(false);
  });
});
