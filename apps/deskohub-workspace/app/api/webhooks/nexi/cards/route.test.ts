import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Effect, Layer } from "effect";
import { CustomerAccountAccessError } from "@/features/account/customer-account";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";

const savedCardModule = await import(
  "@/features/account/backend/saved-card.service"
);
const { SavedCardError } = savedCardModule;

type SettledOutcome =
  | "confirmed"
  | "pending"
  | "cancelled"
  | "failed"
  | "not_found";

const workspaceLogs = captureWorkspaceLogs();

const securityToken = "synthetic-security-token-4815";
const orderId = "card-order-16";

let reconcile: Effect.Effect<
  SettledOutcome,
  InstanceType<typeof SavedCardError> | CustomerAccountAccessError
>;
const reconciled: {
  readonly orderId: string;
  readonly presentedSecurityToken: string | undefined;
}[] = [];

beforeEach(() => {
  reconcile = Effect.succeed("confirmed");
  reconciled.length = 0;
  workspaceLogs.reset();
});

class FakeSavedCardService extends savedCardModule.SavedCardService {
  static override Live = Layer.mock(savedCardModule.SavedCardService, {
    reconcileEnrollmentByOrderId: (orderId, presentedSecurityToken) =>
      Effect.suspend(() => {
        reconciled.push({ orderId, presentedSecurityToken });
        return reconcile;
      }),
  });
}

mock.module("@/features/account/backend/saved-card.service", () => ({
  ...savedCardModule,
  SavedCardService: FakeSavedCardService,
}));

const { POST } = await import("./route");

const notify = (body: string) =>
  POST(
    new Request("https://workspace.test/api/webhooks/nexi/cards", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    })
  );

const notification = (
  token: { readonly securityToken?: string } = { securityToken }
) =>
  JSON.stringify({
    eventId: "synthetic-event-23",
    ...token,
    operation: {
      orderId,
      operationType: "CARD_VERIFICATION",
      operationResult: "EXECUTED",
    },
  });

const loggedText = () =>
  JSON.stringify(
    workspaceLogs.records().map(({ body, attributes }) => ({
      body,
      attributes,
    }))
  );

describe("POST /api/webhooks/nexi/cards", () => {
  test.each<SettledOutcome>(["confirmed", "pending", "cancelled", "failed"])(
    "settles the enrollment with the presented token and acknowledges %s",
    async (outcome) => {
      reconcile = Effect.succeed(outcome);

      const response = await notify(notification());

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ message: "Webhook received" });
      expect(reconciled).toEqual([
        { orderId, presentedSecurityToken: securityToken },
      ]);
      expect(loggedText()).toContain(outcome);
    }
  );

  test.each([
    ["absent", {}],
    ["blank", { securityToken: "   " }],
  ] as const)(
    "declines a notification whose security token is %s without settling anything",
    async (_case, token) => {
      const response = await notify(notification(token));

      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({
        code: "nexi_cards_webhook_missing_security_token",
      });
      expect(reconciled).toEqual([]);
    }
  );

  test("declines an unknown order or a mismatched token so Nexi stops retrying", async () => {
    reconcile = Effect.succeed("not_found");

    const response = await notify(notification());

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      code: "nexi_cards_webhook_unknown_enrollment",
    });
    expect(reconciled).toEqual([
      { orderId, presentedSecurityToken: securityToken },
    ]);
  });

  test.each([
    ["a body that is not JSON", "not json"],
    ["a notification without an order", JSON.stringify({ securityToken })],
    [
      "a notification with an empty order",
      JSON.stringify({ securityToken, operation: { orderId: "" } }),
    ],
  ])("rejects %s without settling anything", async (_case, body) => {
    const response = await notify(body);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: "nexi_cards_webhook_parse_failed",
    });
    expect(reconciled).toEqual([]);
  });

  test("asks Nexi to retry while the enrollment can't be checked", async () => {
    reconcile = Effect.fail(new SavedCardError({ code: "unavailable" }));

    const response = await notify(notification());

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      code: "nexi_cards_webhook_unavailable",
    });
  });

  test("asks Nexi to retry while the account is locked by other work", async () => {
    reconcile = Effect.fail(
      new CustomerAccountAccessError({ reason: "unavailable" })
    );

    const response = await notify(notification());

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      code: "nexi_cards_webhook_account_unavailable",
    });
  });

  test.each([
    "card_failed",
    "enrollment_limit",
    "enrollment_unresolved",
  ] as const)("declines a %s failure so Nexi stops retrying", async (code) => {
    reconcile = Effect.fail(new SavedCardError({ code }));

    const response = await notify(notification());

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      code: `nexi_cards_webhook_${code}`,
    });
  });

  test("declines a notification for an account awaiting deletion", async () => {
    reconcile = Effect.fail(
      new CustomerAccountAccessError({ reason: "link-required" })
    );

    const response = await notify(notification());

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      code: "nexi_cards_webhook_account_refused",
    });
    expect(loggedText()).toContain("link-required");
  });

  test("keeps the body and the security token out of the logs", async () => {
    reconcile = Effect.fail(new SavedCardError({ code: "unavailable" }));

    await notify(notification());
    await notify(notification({ securityToken: `${securityToken}-mismatch` }));
    await notify(`{"securityToken":"${securityToken}",`);

    const logged = loggedText();
    expect(logged).toContain("nexi_cards_webhook_unavailable");
    expect(logged).toContain("nexi_cards_webhook_parse_failed");
    expect(logged).not.toContain(securityToken);
    expect(logged).not.toContain(orderId);
    expect(logged).not.toContain("synthetic-event-23");
  });
});
