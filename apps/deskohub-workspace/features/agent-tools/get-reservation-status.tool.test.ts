import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { getReservationStatusTool } from "@deskohub/workspace-backend/features/agent-tools/get-reservation-status.tool";
import {
  type WorkspaceReservation,
  WorkspaceReservationRepository,
} from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer, Option } from "effect";
import type { CustomerAgentScope } from "@/features/account/agent-scopes";
import {
  type CustomerAgentGrant,
  customerAgentClientIdSchema,
} from "@/features/account/backend/auth/customer-agent-authorization.service";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import {
  CheckoutStatusService,
  type CheckoutStatusViewModel,
} from "@/features/checkout/backend/checkout/checkout-status.service";
import { checkoutStatusKinds } from "@/features/checkout/checkout-status-kind";
import { workspaceReservationFixture } from "@/features/reservation/backend/workspace-reservation.test-utils";
import { dotyposCustomerIdSchema } from "@/features/reservation/dotypos-customer";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { NoReservationInvitees } from "@/features/reservation-invitees/backend/reservation-invitees.test-utils";
import { ReviewSandboxMock } from "@/features/review-accounts/backend/review-sandbox.service.mock";
import { inMemoryCustomerAgentCallServices } from "./agent-tools.test-utils";

const accountId = customerAccountIdSchema.make("account-1");
const linkedCustomerId = dotyposCustomerIdSchema.make("60111");

let stored: WorkspaceReservation | null;
const getStatus = mock(
  ({
    orderId,
  }: {
    readonly orderId: WorkspaceReservationId;
    readonly includeSupportContact?: boolean;
  }): Effect.Effect<CheckoutStatusViewModel> =>
    Effect.succeed({
      kind: "cowork",
      orderId,
      returnOutcome: "unknown",
      status: "fulfilled",
      paymentStatus: "paid",
      fulfillmentStatus: "fulfilled",
      summary: {
        kind: "cowork",
        entryTier: "open-space",
        coffee: false,
        price: { value: 29_000, exponent: 2, currency: "CZK" },
        reservedFrom: Temporal.Instant.from("2099-07-01T06:00:00Z"),
        reservedUntil: Temporal.Instant.from("2099-07-01T22:00:00Z"),
      },
      table: { mode: "shared", name: "Desk 1" },
      supportContactPrefill: {
        name: "Someone",
        email: testEmailAddress("someone"),
      },
    })
);

const services = Layer.mergeAll(
  Layer.mock(WorkspaceReservationRepository, {
    findById: () => Effect.succeed(stored),
  }),
  ReviewSandboxMock({ isOrderOf: () => Effect.succeed(false) }),
  NoReservationInvitees,
  Layer.mock(CheckoutStatusService, { getStatus }),
  inMemoryCustomerAgentCallServices(({ accountId }) => ({
    ownership: {
      activeAccountId: Effect.succeed(accountId),
      resolve: Effect.succeed({
        accountId,
        dotyposCustomerId: linkedCustomerId,
      }),
    },
  }))
);

const grant: CustomerAgentGrant = {
  accountId,
  clientId: customerAgentClientIdSchema.make(
    "https://assistant.example/client.json"
  ),
  scopes: new Set<CustomerAgentScope>(["reservations:read"]),
};

const status = (orderId = "order-1") =>
  getReservationStatusTool
    .call(
      { order_id: orderId, locale: "cs-CZ" },
      Option.some({ grant, accessToken: "token" })
    )
    .pipe(Effect.provide(services), Effect.result, Effect.runPromise);

describe("get_reservation_status", () => {
  beforeEach(() => {
    getStatus.mockClear();
    stored = workspaceReservationFixture({
      authorAccountId: accountId,
      dotyposCustomerId: dotyposCustomerIdSchema.make("90000"),
    });
  });

  test("reports the status of an order the customer authored, without contact or table details", async () => {
    const result = await status();

    expect(result).toMatchObject({
      _tag: "Success",
      success: {
        order_id: "order-1",
        family: "cowork",
        status: "fulfilled",
        payment_status: "paid",
        fulfillment_status: "fulfilled",
        starts_at: "2099-07-01T06:00:00Z",
        ends_at: "2099-07-01T22:00:00Z",
        stay: "day",
        total: { amount: 290, currency: "CZK" },
        // Locale-agnostic: the proxy opens it in the customer's language.
        status_url: expect.stringMatching(
          /:\/\/[^/]+\/reservation\/status\/order-1$/
        ),
      },
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(testEmailAddress("someone"));
    expect(serialized).not.toContain("Desk 1");
    expect(serialized).not.toContain("x-vercel-protection-bypass");
    expect(serialized).not.toContain("setup_starts_at");
    // The tool never returns contact details, so it skips their uncached read.
    expect(getStatus).toHaveBeenCalledWith(
      expect.objectContaining({ includeSupportContact: false })
    );
  });

  test("reports a replaced booking as cancelled, whatever its payment came to", async () => {
    getStatus.mockImplementationOnce(({ orderId }) =>
      Effect.succeed({
        kind: "cowork",
        orderId,
        returnOutcome: "unknown",
        status: "reservation_cancelled",
        paymentStatus: "failed",
        fulfillmentStatus: "not_started",
      })
    );

    expect(await status()).toMatchObject({
      _tag: "Success",
      success: { status: "reservation_cancelled", payment_status: "failed" },
    });
  });

  test("reports an overnight Reserved Desk stay by its booked time", async () => {
    getStatus.mockImplementationOnce(({ orderId }) =>
      Effect.succeed({
        kind: "cowork",
        orderId,
        returnOutcome: "unknown",
        status: "fulfilled",
        paymentStatus: "paid",
        fulfillmentStatus: "fulfilled",
        summary: {
          kind: "cowork",
          entryTier: "reserved-desk",
          coffee: false,
          price: { value: 41_000, exponent: 2, currency: "CZK" },
          reservedFrom: Temporal.Instant.from("2099-07-01T10:00:00Z"),
          reservedUntil: Temporal.Instant.from("2099-07-02T10:00:00Z"),
        },
      })
    );

    expect(await status()).toMatchObject({
      _tag: "Success",
      success: { family: "cowork", stay: "overnight" },
    });
  });

  test("reports the booked time and setup start of an early-setup meeting room", async () => {
    getStatus.mockImplementationOnce(({ orderId }) =>
      Effect.succeed({
        kind: "meeting-room",
        orderId,
        returnOutcome: "unknown",
        status: "fulfilled",
        paymentStatus: "paid",
        fulfillmentStatus: "fulfilled",
        summary: {
          kind: "meeting-room",
          earlySetup: true,
          price: { value: 45_000, exponent: 2, currency: "CZK" },
          reservedFrom: Temporal.Instant.from("2099-07-01T08:00:00Z"),
          reservedUntil: Temporal.Instant.from("2099-07-01T09:00:00Z"),
          setupFrom: Temporal.Instant.from("2099-07-01T07:45:00Z"),
        },
      })
    );

    const result = await status();

    expect(result).toMatchObject({
      _tag: "Success",
      success: {
        family: "meeting-room",
        starts_at: "2099-07-01T08:00:00Z",
        ends_at: "2099-07-01T09:00:00Z",
        setup_starts_at: "2099-07-01T07:45:00Z",
      },
    });
    expect(JSON.stringify(result)).not.toContain('"stay"');
  });

  test("reports an order booked for the customer's linked profile", async () => {
    stored = workspaceReservationFixture({
      authorAccountId: null,
      dotyposCustomerId: linkedCustomerId,
    });

    expect((await status())._tag).toBe("Success");
  });

  test("accepts every reportable status in its output and refuses not_found", async () => {
    const result = await status();
    if (result._tag !== "Success") throw new Error("Expected an own order");

    for (const kind of checkoutStatusKinds) {
      const output = { ...result.success, status: kind };
      const validation =
        await getReservationStatusTool.output["~standard"].validate(output);

      if (kind === "not_found") {
        expect(validation).toMatchObject({ issues: expect.any(Array) });
      } else {
        expect(validation).toEqual({ value: output });
      }
    }
  });

  test("refuses another customer's order exactly like a missing one", async () => {
    stored = workspaceReservationFixture({
      authorAccountId: customerAccountIdSchema.make("another-account"),
      dotyposCustomerId: dotyposCustomerIdSchema.make("90001"),
    });
    const foreign = await status();
    stored = null;
    const missing = await status("missing-order");

    for (const result of [foreign, missing]) {
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { details: { code: "reservation_not_found" } },
      });
    }
    expect(getStatus).not.toHaveBeenCalled();
  });

  test.each(["pending", "payment_pending_delayed"] as const)(
    "reports a declined attempt with the booking summary while the order stays %s",
    async (kind) => {
      getStatus.mockImplementationOnce(({ orderId }) =>
        Effect.succeed({
          kind: "cowork",
          orderId,
          returnOutcome: "unknown",
          status: kind,
          paymentStatus: "pending",
          fulfillmentStatus: "not_started",
          cardDeclined: true,
          summary: {
            kind: "cowork",
            entryTier: "open-space",
            coffee: false,
            price: { value: 29_000, exponent: 2, currency: "CZK" },
            reservedFrom: Temporal.Instant.from("2099-07-01T06:00:00Z"),
            reservedUntil: Temporal.Instant.from("2099-07-01T22:00:00Z"),
          },
          table: { mode: "shared", name: "Desk 1" },
          supportContactPrefill: {
            name: "Someone",
            email: testEmailAddress("someone"),
          },
        })
      );
      const result = await status();
      if (result._tag !== "Success") throw new Error("Expected an own order");
      // The public fields are exhaustive. No contact, provider or payment details.
      expect(result.success).toEqual({
        order_id: "order-1",
        family: "cowork",
        status: kind,
        payment_status: "pending",
        fulfillment_status: "not_started",
        card_declined: true,
        starts_at: "2099-07-01T06:00:00Z",
        ends_at: "2099-07-01T22:00:00Z",
        stay: "day",
        total: { amount: 290, currency: "CZK" },
        status_url: expect.stringMatching(
          /:\/\/[^/]+\/reservation\/status\/order-1$/
        ),
      });
      const output = getReservationStatusTool.output["~standard"];
      expect(await output.validate(result.success)).toEqual({
        value: result.success,
      });
      expect(
        await output.validate({ ...result.success, card_declined: false })
      ).toMatchObject({ issues: expect.any(Array) });
    }
  );

  test("still reports a decline when the order summary is unavailable", async () => {
    getStatus.mockImplementationOnce(({ orderId }) =>
      Effect.succeed({
        kind: "cowork",
        orderId,
        returnOutcome: "unknown",
        status: "pending",
        paymentStatus: "pending",
        fulfillmentStatus: "not_started",
        cardDeclined: true,
      })
    );
    const result = await status();
    if (result._tag !== "Success") throw new Error("Expected an own order");
    expect(result.success.card_declined).toBe(true);
    expect(result.success).not.toHaveProperty("total");
    expect(result.success).not.toHaveProperty("starts_at");
  });

  test.each([
    ["pending", "pending", undefined],
    ["payment_pending_delayed", "pending", undefined],
    ["payment_failed", "failed", undefined],
    ["cancelled", "cancelled", undefined],
    ["expired", "expired", undefined],
    ["pending", "paid", true],
    ["reservation_cancelled", "pending", true],
    ["fulfilled", "paid", true],
    ["late_payment_review", "pending", true],
  ] as const)(
    "omits the decline for %s / %s without a pending order and a verified decline",
    async (kind, paymentStatus, cardDeclined) => {
      getStatus.mockImplementationOnce(({ orderId }) =>
        Effect.succeed({
          kind: "cowork",
          orderId,
          returnOutcome: "unknown",
          status: kind,
          paymentStatus,
          fulfillmentStatus: "not_started",
          cardDeclined,
        })
      );
      const result = await status();
      if (result._tag !== "Success") throw new Error("Expected an own order");
      expect(result.success).not.toHaveProperty("card_declined");
    }
  );

  test("requires reservations:read before loading the order", async () => {
    const wrongScopeGrant: CustomerAgentGrant = {
      ...grant,
      scopes: new Set<CustomerAgentScope>(["reservations:create"]),
    };
    const unauthorized = await getReservationStatusTool
      .call(
        { order_id: "order-1", locale: "cs-CZ" },
        Option.some({ grant: wrongScopeGrant, accessToken: "token" })
      )
      .pipe(Effect.provide(services), Effect.result, Effect.runPromise);
    expect(unauthorized._tag).toBe("Failure");
    expect(getStatus).not.toHaveBeenCalled();
  });
});
