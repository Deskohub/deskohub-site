import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import { Effect } from "effect";
import { m } from "@/features/i18n";
import { mockWorkspaceActionRequest } from "@/shared/testing/workspace-action-request.test-utils";

mock.module("server-only", () => ({}));
const request = await mockWorkspaceActionRequest({ botId: "bot" });
const remote = mock(() => Effect.die("Unexpected reservation submission RPC"));

mock.module(
  "@/features/checkout/backend/checkout/reservation-payment-transport.server",
  () => ({ submitReservationRemotely: remote })
);

const { submitReservation } = await import("./submit-reservation");

describe("submitReservation", () => {
  test.each(["local", "rpc"])(
    "rejects a bot before resolving the %s checkout transport",
    async (transport) => {
      const previous = process.env.WORKSPACE_CHECKOUT_TRANSPORT;
      process.env.WORKSPACE_CHECKOUT_TRANSPORT = transport;
      request.checkBotId.mockClear();
      try {
        const result = await submitReservation({
          locale: "en-US",
          payStateToken: "synthetic-pay-state",
          legalConsent: true,
        });
        expect(request.checkBotId).toHaveBeenCalledTimes(1);
        expect(remote).not.toHaveBeenCalled();
        expect(result).toEqual({
          serverError: m.automatedRequestRejected({}, { locale: "en-US" }),
        });
      } finally {
        if (previous === undefined) {
          delete process.env.WORKSPACE_CHECKOUT_TRANSPORT;
        } else {
          process.env.WORKSPACE_CHECKOUT_TRANSPORT = previous;
        }
      }
    }
  );
});
