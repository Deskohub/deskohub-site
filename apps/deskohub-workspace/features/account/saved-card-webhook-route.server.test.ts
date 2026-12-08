import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { rejectionOf } from "@/shared/testing/promise-outcome.test-utils";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";
import { SavedCardError, SavedCardService } from "./backend/saved-card.service";
import {
  CustomerAccountAccessError,
  CustomerAccountFailureCause,
} from "./customer-account";
import { makeSavedCardWebhookPost } from "./saved-card-webhook-route.server";

type SettledOutcome =
  | "confirmed"
  | "pending"
  | "cancelled"
  | "failed"
  | "not_found";

const workspaceLogs = captureWorkspaceLogs();

const securityToken = "synthetic-security-token-4815";
const orderId = "card-order-16";
const eventId = "synthetic-event-23";

let reconcile: Effect.Effect<
  SettledOutcome,
  SavedCardError | CustomerAccountAccessError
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

const savedCards = Layer.mock(SavedCardService, {
  reconcileEnrollmentByOrderId: (orderId, presentedSecurityToken) =>
    Effect.suspend(() => {
      reconciled.push({ orderId, presentedSecurityToken });
      return reconcile;
    }),
});

const POST = makeSavedCardWebhookPost(savedCards);

const notify = (body: string, post = POST) =>
  post(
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
    eventId,
    ...token,
    operation: {
      orderId,
      operationType: "CARD_VERIFICATION",
      operationResult: "EXECUTED",
    },
  });

/** Each log record's severity and the fields logged beside its message. */
const loggedFields = () =>
  workspaceLogs.records().map(({ body, severityText }) => ({
    severityText,
    ...(Array.isArray(body) && typeof body[1] === "string"
      ? JSON.parse(body[1])
      : {}),
  }));

const loggedText = () =>
  JSON.stringify(
    workspaceLogs.records().map(({ body, attributes }) => ({
      body,
      attributes,
    }))
  );

describe("saved card webhook", () => {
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
      expect(loggedFields()).toContainEqual({ severityText: "info", outcome });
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
    ["a JSON number", "42"],
    ["a JSON array", "[]"],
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

  test.each([
    [
      "the enrollment can't be checked",
      new SavedCardError({ code: "unavailable" }),
      "nexi_cards_webhook_unavailable",
    ],
    [
      "the account's section can't be entered",
      new CustomerAccountAccessError({ reason: "unavailable" }),
      "nexi_cards_webhook_account_unavailable",
    ],
  ] as const)("asks Nexi to retry while %s", async (_case, failure, code) => {
    reconcile = Effect.fail(failure);

    const response = await notify(notification());

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code });
  });

  test.each([
    ["card_failed", new SavedCardError({ code: "card_failed" })],
    ["enrollment_limit", new SavedCardError({ code: "enrollment_limit" })],
    [
      "enrollment_unresolved",
      new SavedCardError({ code: "enrollment_unresolved" }),
    ],
    [
      "account_link_required",
      new CustomerAccountAccessError({ reason: "link-required" }),
    ],
    [
      "account_unauthenticated",
      new CustomerAccountAccessError({ reason: "unauthenticated" }),
    ],
  ] as const)(
    "declines a %s failure so Nexi stops retrying",
    async (code, failure) => {
      reconcile = Effect.fail(failure);

      const response = await notify(notification());

      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({
        code: `nexi_cards_webhook_${code}`,
      });
    }
  );

  test("logs an account failure's fixed cause code", async () => {
    reconcile = Effect.fail(
      new CustomerAccountAccessError({
        reason: "unavailable",
        cause: new CustomerAccountFailureCause({ code: "account-link.lock" }),
      })
    );

    await notify(notification());

    expect(loggedFields()).toContainEqual({
      severityText: "error",
      errorCode: "nexi_cards_webhook_account_unavailable",
      failureCode: "account-link.lock",
    });
  });

  test("answers 500 so Nexi redelivers when the service can't be built", async () => {
    const unbuildable = makeSavedCardWebhookPost(
      Layer.effect(
        SavedCardService,
        Effect.fail(new Error("synthetic Nexi configuration failure"))
      )
    );

    const response = await notify(notification(), unbuildable);

    expect(response.status).toBe(500);
    expect(loggedText()).not.toContain(securityToken);
  });

  test("leaves a defect to the runner, which fails the delivery so Nexi redelivers", async () => {
    reconcile = Effect.die(new Error("synthetic reconciliation defect"));

    expect(await rejectionOf(notify(notification()))).toBeDefined();
  });

  test("keeps the body, token, order, and event out of the logs", async () => {
    reconcile = Effect.fail(new SavedCardError({ code: "unavailable" }));

    await notify(notification());
    await notify(notification({ securityToken: `${securityToken}-mismatch` }));
    await notify(`{"securityToken":"${securityToken}",`);

    const logged = loggedText();
    expect(logged).toContain("nexi_cards_webhook_unavailable");
    expect(logged).toContain("nexi_cards_webhook_parse_failed");
    expect(logged).not.toContain(securityToken);
    expect(logged).not.toContain(orderId);
    expect(logged).not.toContain(eventId);
  });
});
