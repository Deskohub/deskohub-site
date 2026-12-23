import "@/shared/testing/workspace-test-env";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Config, ConfigProvider, Effect, Layer } from "effect";
import { m } from "@/features/i18n";
import { mockWorkspaceActionRequest } from "@/shared/testing/workspace-action-request.test-utils";

mock.module("server-only", () => ({}));
// The real action boundary runs outside a Next request.
const request = await mockWorkspaceActionRequest({ botId: "bot" });

const preparePayStateRemotely = mock(() =>
  Effect.die("Unexpected checkout RPC")
);
mock.module("./prepare-pay-state-transport.server", () => ({
  preparePayStateRemotely,
}));

const openDotypos = mock(() =>
  Effect.fail(
    new Config.ConfigError(
      new ConfigProvider.SourceError({
        message: "Synthetic provider detail",
      })
    )
  )
);
mock.module("@/shared/backend/config/dotypos.config", () => ({
  WorkspaceDotyposLayer: Layer.effectDiscard(Effect.suspend(openDotypos)),
}));

const booking = {
  locale: "en-US",
  checkoutSessionId: "synthetic-checkout-session",
  checkoutAttemptId: "synthetic-checkout-attempt",
  advertisedPriceToken: "synthetic-advertised-price-token",
  customer: "account",
  reservation: {
    kind: "cowork",
    entryTier: "open-space",
    date: "2099-07-01",
    coffee: false,
    name: "Synthetic Customer",
    email: testEmailAddress("synthetic.bot"),
    phone: "+420 777 777 777",
    billing: { purpose: "personal", invoice: "none" },
  },
} as const;
const { preparePayState } = await import("./prepare-pay-state");

describe("preparePayState", () => {
  const previous = process.env.WORKSPACE_CHECKOUT_TRANSPORT;
  beforeEach(() => {
    request.reset();
    openDotypos.mockClear();
    preparePayStateRemotely.mockClear();
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.WORKSPACE_CHECKOUT_TRANSPORT;
    else process.env.WORKSPACE_CHECKOUT_TRANSPORT = previous;
  });
  test.each(["local", "rpc"])(
    "rejects a bot before using %s checkout",
    async (transport) => {
      process.env.WORKSPACE_CHECKOUT_TRANSPORT = transport;
      const result = await preparePayState(booking);
      expect(request.checkBotId).toHaveBeenCalledTimes(1);
      expect(preparePayStateRemotely).not.toHaveBeenCalled();
      expect(openDotypos).not.toHaveBeenCalled();
      expect(result).toEqual({
        serverError: m.automatedRequestRejected({}, { locale: booking.locale }),
      });
    }
  );

  test.each(["en-US", "cs-CZ"] as const)(
    "reports a localized error for a human when the booking provider fails to start in %s",
    async (locale) => {
      process.env.WORKSPACE_CHECKOUT_TRANSPORT = "local";
      request.checkBotId.mockResolvedValueOnce({
        isHuman: true,
        isBot: false,
        isVerifiedBot: false,
        verifiedBotName: undefined,
        verifiedBotCategory: undefined,
        bypassed: false,
        classificationReason: undefined,
      });
      const result = await preparePayState({ ...booking, locale });
      expect(request.checkBotId).toHaveBeenCalledTimes(1);
      expect(openDotypos).toHaveBeenCalledTimes(1);
      expect(preparePayStateRemotely).not.toHaveBeenCalled();
      expect(result).toEqual({
        serverError: m.reservationErrorMessage({}, { locale }),
      });
    }
  );
});
