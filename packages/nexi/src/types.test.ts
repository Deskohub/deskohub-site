import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import {
  checkNexiWebhookSecurityToken,
  decodeNexiWebhookNotification,
  deriveNexiWebhookEventIdentity,
  getNexiMaskedInstrumentSuffix,
  NexiContractIdSchema,
  NexiOperationIdSchema,
  NexiOrderIdSchema,
  NexiWebhookEventIdSchema,
  nexiContractTypes,
  normalizeNexiPaymentCircuit,
  normalizeNexiWebhookNotification,
  toNexiCardContract,
} from "./types";

const nexiOrderId = Schema.decodeUnknownSync(NexiOrderIdSchema);
const nexiOperationId = Schema.decodeUnknownSync(NexiOperationIdSchema);
const nexiWebhookEventId = Schema.decodeUnknownSync(NexiWebhookEventIdSchema);
const nexiContractId = Schema.decodeUnknownSync(NexiContractIdSchema);

describe("Nexi webhook types", () => {
  test("normalizes webhook payloads and derives identity", async () => {
    const notification = await Effect.runPromise(
      decodeNexiWebhookNotification({
        eventId: nexiWebhookEventId(" event-id "),
        eventTime: " 2026-06-20T10:00:00Z ",
        securityToken: " security-token ",
        operation: {
          orderId: nexiOrderId("order-id"),
          operationId: nexiOperationId(" operation-id "),
          operationType: " CAPTURE ",
          operationResult: " EXECUTED ",
          operationTime: " 2026-06-20T10:01:00Z ",
          operationAmount: " 5000 ",
          operationCurrency: " CZK ",
        },
      })
    );

    expect(notification).toEqual({
      eventId: nexiWebhookEventId("event-id"),
      eventTime: "2026-06-20T10:00:00Z",
      securityToken: "security-token",
      operation: {
        orderId: nexiOrderId("order-id"),
        operationId: nexiOperationId("operation-id"),
        operationType: "CAPTURE",
        operationResult: "EXECUTED",
        operationTime: "2026-06-20T10:01:00Z",
        operationAmount: "5000",
        operationCurrency: "CZK",
      },
    });
    expect(deriveNexiWebhookEventIdentity(notification)).toEqual({
      eventId: nexiWebhookEventId("event-id"),
      source: "provider",
    });

    expect(
      deriveNexiWebhookEventIdentity({
        operation: notification.operation,
      }).eventId
    ).toBe(
      nexiWebhookEventId(
        "nexi:order-id:operation-id:CAPTURE:EXECUTED:2026-06-20T10:01:00Z:5000:CZK"
      )
    );
  });

  test("reports security token match and mismatch", () => {
    expect(
      checkNexiWebhookSecurityToken({
        notificationSecurityToken: "token",
        expectedSecurityToken: "token",
      })
    ).toEqual({ status: "match" });
    expect(
      checkNexiWebhookSecurityToken({
        notificationSecurityToken: "token",
        expectedSecurityToken: "other",
      })
    ).toEqual({ status: "mismatch" });
    expect(
      checkNexiWebhookSecurityToken({
        notificationSecurityToken: "token",
        expectedSecurityToken: "token-with-a-longer-value",
      })
    ).toEqual({ status: "mismatch" });
  });

  test("reports a notification without a security token as absent", () => {
    for (const notificationSecurityToken of [undefined, "", " "]) {
      expect(
        checkNexiWebhookSecurityToken({
          notificationSecurityToken,
          expectedSecurityToken: "token",
        })
      ).toEqual({ status: "absent" });
    }
  });

  test("never matches when no security token was issued", () => {
    for (const expectedSecurityToken of [undefined, null, "", " "]) {
      expect(
        checkNexiWebhookSecurityToken({
          notificationSecurityToken: "token",
          expectedSecurityToken,
        })
      ).toEqual({ status: "mismatch" });
    }
    expect(
      checkNexiWebhookSecurityToken({
        notificationSecurityToken: undefined,
        expectedSecurityToken: null,
      })
    ).toEqual({ status: "absent" });
  });

  test("normalizes empty optional strings away", () => {
    expect(
      normalizeNexiWebhookNotification({
        eventId: nexiWebhookEventId(" "),
        securityToken: " ",
        operation: {
          orderId: nexiOrderId("order-id"),
          operationId: nexiOperationId(" "),
        },
      })
    ).toEqual({
      eventId: undefined,
      eventTime: undefined,
      securityToken: undefined,
      operation: {
        orderId: nexiOrderId("order-id"),
        operationId: undefined,
        operationType: undefined,
        operationResult: undefined,
        operationTime: undefined,
        operationAmount: undefined,
        operationCurrency: undefined,
      },
    });
  });
});

describe("Nexi card contract types", () => {
  test("bounds contract identifiers to 18 characters", () => {
    expect(String(nexiContractId("x".repeat(18)))).toBe("x".repeat(18));
    expect(() => nexiContractId("")).toThrow();
    expect(() => nexiContractId("x".repeat(19))).toThrow();
  });

  test("reads only the digits of a masked instrument", () => {
    expect(getNexiMaskedInstrumentSuffix("***6152")).toBe("6152");
    expect(getNexiMaskedInstrumentSuffix(" *** 42 ")).toBe("42");
    expect(getNexiMaskedInstrumentSuffix("411111******1111")).toBe("1111");
    expect(getNexiMaskedInstrumentSuffix("****-1234")).toBe("1234");
    expect(getNexiMaskedInstrumentSuffix("4111111111111111")).toBeUndefined();
    expect(getNexiMaskedInstrumentSuffix("***12345")).toBeUndefined();
    expect(getNexiMaskedInstrumentSuffix("card ending 1234")).toBeUndefined();
  });

  test("normalizes known payment circuits", () => {
    expect(normalizeNexiPaymentCircuit("visa")).toBe("VISA");
    expect(normalizeNexiPaymentCircuit(" MasterCard ")).toBe("MC");
    expect(normalizeNexiPaymentCircuit("MC")).toBe("MC");
    expect(normalizeNexiPaymentCircuit("amex")).toBe("AMEX");
    expect(normalizeNexiPaymentCircuit("SOME_OTHER_CIRCUIT")).toBeUndefined();
  });
});

describe("toNexiCardContract", () => {
  const entry = {
    contractId: "contract-1",
    contractType: "CIT",
    paymentCircuit: "VISA",
    paymentInstrumentInfo: "***6152",
  };

  test("keeps the contract type and safe display fields", () => {
    expect(toNexiCardContract(entry)).toEqual({
      contractId: nexiContractId("contract-1"),
      contractType: "CIT",
      circuit: "VISA",
      maskedInstrumentSuffix: "6152",
    });
    for (const contractType of nexiContractTypes) {
      expect(toNexiCardContract({ ...entry, contractType })?.contractType).toBe(
        contractType
      );
    }
  });

  test("omits display fields Nexi leaves out or reports unsafely", () => {
    expect(
      toNexiCardContract({ contractId: " contract-1 ", contractType: "CIT" })
    ).toEqual({
      contractId: nexiContractId("contract-1"),
      contractType: "CIT",
    });
    expect(
      toNexiCardContract({
        ...entry,
        paymentInstrumentInfo: "4111111111111111",
      })
    ).not.toHaveProperty("maskedInstrumentSuffix");
  });

  test("rejects entries without a valid identifier or contract type", () => {
    expect(toNexiCardContract({ ...entry, contractId: "   " })).toBeUndefined();
    expect(
      toNexiCardContract({ ...entry, contractId: undefined })
    ).toBeUndefined();
    expect(
      toNexiCardContract({ ...entry, contractId: "x".repeat(19) })
    ).toBeUndefined();
    expect(
      toNexiCardContract({ ...entry, contractType: "NOT_A_TYPE" })
    ).toBeUndefined();
    expect(
      toNexiCardContract({ ...entry, contractType: undefined })
    ).toBeUndefined();
  });
});
