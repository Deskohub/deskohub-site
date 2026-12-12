import { describe, expect, test } from "bun:test";
import { workspaceE2EMaximumSameDateCoworkReservations } from "../capacity";
import { makeCoworkCheckoutData } from "../checkout/data";
import { isNexiHostedPaymentUrl } from "../checkout/nexi-hosted-page";
import { addRedaction, redact } from "../redaction";
import {
  workspaceE2EPlaywrightCheckoutTimeout,
  workspaceE2ESavedPaymentCardCaseTimeout,
  workspaceE2ETimeouts,
} from "../timeouts";
import {
  availableSavedCardDate,
  isAppReservationPaymentReturnUrl,
  isSavedCardBillingUrl,
} from "./saved-payment-card";

describe("availableSavedCardDate", () => {
  test("leaves capacity for the website and app reservations on its allocated date", () => {
    const date = "2026-12-30";
    const maximum = workspaceE2EMaximumSameDateCoworkReservations["open-space"];
    const plannedCase = (index: number) => ({
      checkoutStates: [
        {
          data: makeCoworkCheckoutData(
            "https://preview.workspace.deskohub.cz",
            date,
            `saved-card-capacity-${index}`
          ),
        },
      ],
    });

    expect(
      availableSavedCardDate(
        [date],
        Array.from({ length: maximum - 2 }, (_, index) => plannedCase(index))
      )
    ).toBe(date);
    expect(
      availableSavedCardDate(
        [date],
        Array.from({ length: maximum - 1 }, (_, index) => plannedCase(index))
      )
    ).toBeUndefined();
  });
});

test("the checkout lane watchdog covers both saved-card enrollment and payment journeys", () => {
  const caseTimeout = workspaceE2ESavedPaymentCardCaseTimeout();
  expect(caseTimeout).toBe(
    workspaceE2ETimeouts.savedPaymentCardCase +
      2 * workspaceE2ETimeouts.checkoutCase +
      2 * workspaceE2ETimeouts.hostedPayment
  );
  expect(workspaceE2EPlaywrightCheckoutTimeout).toBeGreaterThanOrEqual(
    caseTimeout +
      workspaceE2ETimeouts.artifactCapture +
      workspaceE2ETimeouts.cleanupAction +
      workspaceE2ETimeouts.datasource
  );
});

describe("isAppReservationPaymentReturnUrl", () => {
  const baseUrl = "https://preview.workspace.deskohub.cz";

  test("matches the app reservation status URL after hosted payment", () => {
    expect(
      isAppReservationPaymentReturnUrl(
        "https://preview.workspace.deskohub.cz/app/reservations/order-1?after=payment",
        baseUrl
      )
    ).toBe(true);
  });

  test("rejects other paths, origins, and non-payment visits", () => {
    for (const url of [
      "https://preview.workspace.deskohub.cz/app/account/payment-methods?after=payment",
      "https://preview.workspace.deskohub.cz/app/reservations/order-1",
      "https://other.example.test/app/reservations/order-1?after=payment",
      "not-a-url",
    ]) {
      expect(isAppReservationPaymentReturnUrl(url, baseUrl)).toBe(false);
    }
  });
});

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
