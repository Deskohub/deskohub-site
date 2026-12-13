import { describe, expect, test } from "bun:test";
import { postOrderInvoiceSiteUrl } from "./post-order-invoice-path";

const origin = "https://workspace.deskohub.test";
const capabilityPath =
  "/cs-CZ/reservation/invoice/synthetic-order?accessToken=synthetic-token";
const orderId = "synthetic-order";

describe("postOrderInvoiceSiteUrl", () => {
  test("accepts the customer's localized invoice capability path", () => {
    expect(
      postOrderInvoiceSiteUrl(capabilityPath, origin, orderId, "cs-CZ")
    ).toBe(`${origin}${capabilityPath}`);
  });

  test.each([
    "//attacker.example/cs-CZ/reservation/invoice/order?accessToken=token",
    "https://attacker.example/cs-CZ/reservation/invoice/order?accessToken=token",
    "/xx-XX/reservation/invoice/order?accessToken=token",
    "/cs-CZ/reservation/status/order?accessToken=token",
    "/cs-CZ/reservation/invoice/synthetic-order/extra?accessToken=token",
    "/cs-CZ/reservation/invoice/order",
    "/cs-CZ/reservation/invoice/order?accessToken=one&accessToken=two",
    "/cs-CZ/reservation/invoice/order?accessToken=token&redirect=https://attacker.example",
    "/cs-CZ/reservation/invoice/order?accessToken=token#fragment",
  ])("rejects an unsafe or non-canonical path: %s", (path) => {
    expect(
      postOrderInvoiceSiteUrl(path, origin, orderId, "cs-CZ")
    ).toBeUndefined();
  });

  test("rejects a path whose order or locale differs from the response", () => {
    expect(
      postOrderInvoiceSiteUrl(
        capabilityPath.replace(orderId, "another-order"),
        origin,
        orderId,
        "cs-CZ"
      )
    ).toBeUndefined();
    expect(
      postOrderInvoiceSiteUrl(capabilityPath, origin, orderId, "en-US")
    ).toBeUndefined();
  });
});
