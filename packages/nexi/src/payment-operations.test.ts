import { describe, expect, test } from "bun:test";
import {
  isDeclinedNexiPaymentOperation,
  isFailedNexiPaymentOperation,
  isMoneylessNexiPaymentOperation,
  isNexiFailureResult,
} from "./payment-operations";

describe("Nexi payment operation results", () => {
  test("reads failure results in any case", () => {
    expect(isNexiFailureResult("declined")).toBe(true);
    expect(isNexiFailureResult("THREEDS_FAILED")).toBe(true);
    expect(isNexiFailureResult("EXECUTED")).toBe(false);
    expect(isNexiFailureResult("PENDING")).toBe(false);
    expect(isNexiFailureResult(undefined)).toBe(false);
  });

  test("a failed payment operation is never a refund", () => {
    expect(
      isFailedNexiPaymentOperation({
        operationType: "AUTHORIZATION",
        operationResult: "DECLINED",
      })
    ).toBe(true);
    expect(
      isFailedNexiPaymentOperation({
        operationType: "REFUND",
        operationResult: "VOIDED",
      })
    ).toBe(false);
    expect(
      isFailedNexiPaymentOperation({
        operationType: "CAPTURE",
        operationResult: "EXECUTED",
      })
    ).toBe(false);
  });

  test("a declined payment operation is a refused authorization or capture only", () => {
    for (const operationResult of ["THREEDS_FAILED", "declined", "CANCELED"]) {
      expect(
        isDeclinedNexiPaymentOperation({
          operationType: "AUTHORIZATION",
          operationResult,
        })
      ).toBe(true);
    }
    for (const operation of [
      { operationType: "AUTHORIZATION", operationResult: "EXECUTED" },
      { operationType: "AUTHORIZATION", operationResult: "PENDING" },
      { operationType: "AUTHORIZATION", operationResult: "VOIDED" },
      { operationType: "AUTHORIZATION", operationResult: undefined },
      { operationType: "VOID", operationResult: "FAILED" },
      { operationType: "REFUND", operationResult: "DECLINED" },
      { operationType: undefined, operationResult: "DECLINED" },
    ]) {
      expect(isDeclinedNexiPaymentOperation(operation)).toBe(false);
    }
  });

  // Every operationType and operationResult Nexi documents, plus none and an
  // unknown one: only these may count as holding no money.
  test("rules money out only for a declined or unfinished payment", () => {
    const moneyless = new Set([
      "PENDING",
      "THREEDS_VALIDATED",
      "DECLINED",
      "DENIED_BY_RISK",
      "DENIED",
      "THREEDS_FAILED",
      "FAILED",
      "CANCELED",
    ]);
    const results = [
      ...moneyless,
      "AUTHORIZED",
      "EXECUTED",
      "VOIDED",
      "REFUNDED",
      "SOMETHING_NEW",
      undefined,
    ];
    for (const operationResult of results) {
      for (const operationType of ["AUTHORIZATION", "capture"]) {
        expect(
          isMoneylessNexiPaymentOperation({ operationType, operationResult })
        ).toBe(operationResult !== undefined && moneyless.has(operationResult));
      }
      for (const operationType of [
        "VOID",
        "REFUND",
        "CANCEL",
        "CARD_VERIFICATION",
        "NOSHOW",
        "INCREMENTAL",
        "DELAY_CHARGE",
        "SOMETHING_NEW",
        undefined,
      ]) {
        expect(
          isMoneylessNexiPaymentOperation({ operationType, operationResult })
        ).toBe(false);
      }
    }
  });
});
