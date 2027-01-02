import { describe, expect, test } from "bun:test";
import type { NexiOrderId } from "@deskohub/nexi";
import { Effect, Result } from "effect";
import {
  accountId,
  cardContract,
  contractOf,
  enrollmentOf,
  expectNoSideEffects,
  type Harness,
  makeHarness,
  nexiStatus,
  orderIdOf,
  seedEnrollment,
  verificationOrder,
} from "./saved-card.service.test-utils";
import { settleSavedCardNotification } from "./saved-card-notification";

const token = "synthetic-notification-token";
const eventId = "synthetic-event-23";

const notification = (orderId: NexiOrderId, securityToken?: string) =>
  JSON.stringify({
    eventId,
    ...(securityToken !== undefined && { securityToken }),
    operation: {
      orderId,
      operationType: "CARD_VERIFICATION",
      operationResult: "EXECUTED",
    },
  });

/** `settled`, or the code and disposition the notification is refused with. */
const settle = async (harness: Harness, body: string) => {
  const result = await Effect.runPromise(
    harness.provide(
      Effect.result(
        settleSavedCardNotification(
          new Request("https://workspace.test/notification", {
            method: "POST",
            body,
          })
        )
      )
    )
  );
  if (Result.isSuccess(result)) return "settled";
  if (result.failure._tag !== "WebhookRefusal") throw result.failure;
  const { code, disposition } = result.failure;
  return [code, disposition.kind];
};

/** An enrollment whose card Nexi has verified and lists. */
const verifiedEnrollment = (harness: Harness) => {
  const enrollment = seedEnrollment(harness.repository, { token });
  harness.nexi.orders.set(
    enrollment.orderId,
    verificationOrder(enrollment.orderId, "EXECUTED")
  );
  harness.nexi.contracts = [cardContract(enrollment.providerContractId)];
  return enrollment;
};

describe("settleSavedCardNotification", () => {
  test("saves the card of the enrollment whose token it carries", async () => {
    const harness = makeHarness();
    const { orderId, providerContractId } = verifiedEnrollment(harness);

    expect(await settle(harness, notification(orderId, token))).toBe("settled");

    expect(enrollmentOf(harness.repository, orderId)?.state).toBe("confirmed");
    expect(contractOf(harness.repository, providerContractId)?.state).toBe(
      "active"
    );
    expect(harness.sections.entries).toEqual([
      { accountId, recheck: "active" },
    ]);
  });

  test("a repeated delivery settles again without another change or Nexi call", async () => {
    const harness = makeHarness();
    const { orderId } = verifiedEnrollment(harness);
    const body = notification(orderId, token);
    await settle(harness, body);
    const writes = [...harness.repository.writes];
    const calls = [...harness.nexi.calls.sequence];

    expect(await settle(harness, body)).toBe("settled");

    expect(harness.repository.writes).toEqual(writes);
    expect(harness.nexi.calls.sequence).toEqual(calls);
  });

  test("ignores a field it doesn't read, even a number too large to be finite", async () => {
    const harness = makeHarness();
    const { orderId } = verifiedEnrollment(harness);
    const body = notification(orderId, token).replace("{", '{"extra":1e400,');

    expect(await settle(harness, body)).toBe("settled");

    expect(enrollmentOf(harness.repository, orderId)?.state).toBe("confirmed");
  });

  test("acknowledges an enrollment Nexi hasn't decided, which stays pending", async () => {
    const harness = makeHarness();
    const { orderId } = seedEnrollment(harness.repository, { token });

    expect(await settle(harness, notification(orderId, token))).toBe("settled");

    expect(enrollmentOf(harness.repository, orderId)?.state).toBe("pending");
  });

  test.each([
    ["an unknown order", token, "unknown_enrollment"],
    ["another token", "synthetic-other-token", "unknown_enrollment"],
    ["a blank token", "   ", "missing_security_token"],
    ["no token", undefined, "missing_security_token"],
  ])("declines %s and changes nothing", async (name, presented, reason) => {
    const harness = makeHarness();
    const enrollment = verifiedEnrollment(harness);
    const orderId =
      name === "an unknown order"
        ? orderIdOf("dhcardunknown3")
        : enrollment.orderId;

    expect(await settle(harness, notification(orderId, presented))).toEqual([
      `nexi_cards_webhook_${reason}`,
      "declined",
    ]);
    expectNoSideEffects(harness);
  });

  test.each([
    ["a body that is not JSON", "{"],
    ["an empty body", ""],
    ["a JSON array", "[]"],
    ["no order", JSON.stringify({ securityToken: token })],
    [
      "a number too large to be finite as the token",
      '{"securityToken":1e400,"operation":{"orderId":"dhcardsynthetic1"}}',
    ],
    [
      "an empty order",
      JSON.stringify({ securityToken: token, operation: { orderId: "" } }),
    ],
  ])("rejects %s and changes nothing", async (_name, body) => {
    const harness = makeHarness();
    verifiedEnrollment(harness);

    expect(await settle(harness, body)).toEqual([
      "nexi_cards_webhook_parse_failed",
      "rejected",
    ]);
    expectNoSideEffects(harness);
  });

  test("asks for another delivery while Nexi is down, and that one saves the card", async () => {
    const harness = makeHarness();
    const { orderId } = verifiedEnrollment(harness);
    const verified = verificationOrder(orderId, "EXECUTED");
    harness.nexi.orders.set(orderId, nexiStatus(503));
    const body = notification(orderId, token);

    expect(await settle(harness, body)).toEqual([
      "nexi_cards_webhook_unavailable",
      "retry",
    ]);
    expect(enrollmentOf(harness.repository, orderId)?.state).toBe("pending");

    harness.nexi.orders.set(orderId, verified);
    expect(await settle(harness, body)).toBe("settled");
    expect(enrollmentOf(harness.repository, orderId)?.state).toBe("confirmed");
  });

  test("asks for another delivery while the database is down", async () => {
    const harness = makeHarness();
    const { orderId } = verifiedEnrollment(harness);
    harness.repository.failing.add("findEnrollmentByOrderId");

    expect(await settle(harness, notification(orderId, token))).toEqual([
      "nexi_cards_webhook_unavailable",
      "retry",
    ]);
  });

  test("declines an account being deleted, which no retry can settle", async () => {
    const harness = makeHarness();
    const { orderId } = verifiedEnrollment(harness);
    harness.sections.deletionMarked.add(accountId);

    expect(await settle(harness, notification(orderId, token))).toEqual([
      "nexi_cards_webhook_account_link_required",
      "declined",
    ]);
    expectNoSideEffects(harness);
  });
});
