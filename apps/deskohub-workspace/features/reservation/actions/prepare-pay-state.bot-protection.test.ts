import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect } from "effect";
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

const { preparePayState } = await import("./prepare-pay-state");

describe("preparePayState", () => {
  test.each(["local", "rpc"])(
    "rejects a bot before using %s checkout",
    async (transport) => {
      const previous = process.env.WORKSPACE_CHECKOUT_TRANSPORT;
      process.env.WORKSPACE_CHECKOUT_TRANSPORT = transport;
      request.checkBotId.mockClear();
      try {
        const result = await preparePayState({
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
        });

        expect(request.checkBotId).toHaveBeenCalledTimes(1);
        expect(preparePayStateRemotely).not.toHaveBeenCalled();
        expect(result).toEqual({
          serverError: m.automatedRequestRejected({}, { locale: "en-US" }),
        });
      } finally {
        if (previous === undefined)
          delete process.env.WORKSPACE_CHECKOUT_TRANSPORT;
        else process.env.WORKSPACE_CHECKOUT_TRANSPORT = previous;
      }
    }
  );
});
