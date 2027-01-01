import { describe, expect, test } from "bun:test";
import {
  findEndingNexiPaymentOperation,
  isDeclinedNexiPaymentOperation,
  isFailedNexiPaymentOperation,
  isMoneylessNexiPaymentOperation,
  isNexiFailureResult,
  isNexiPaymentReturned,
  summarizeKeptNexiMoney,
  summarizeNexiReturns,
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

  test("the latest failure says how the payment ended, the first one without times", () => {
    const failure = (operationResult: string, operationTime?: string) => ({
      operationType: "AUTHORIZATION",
      operationResult,
      operationTime,
    });
    const declined = failure("DECLINED", "2026-08-06 10:00:00.000");
    const left = failure("CANCELED", "2026-08-06 10:01:00.000");
    expect(findEndingNexiPaymentOperation([declined, left])).toBe(left);
    expect(findEndingNexiPaymentOperation([left, declined])).toBe(left);
    const untimed = failure("DECLINED");
    expect(findEndingNexiPaymentOperation([untimed, left])).toBe(untimed);
    expect(findEndingNexiPaymentOperation([])).toBeUndefined();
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

describe("money given back", () => {
  const operation = (
    operationType: string,
    operationResult: string | undefined,
    amount: string | undefined = "35000"
  ) => ({ operationType, operationResult, amount });
  const authorized = operation("AUTHORIZATION", "AUTHORIZED");
  const captured = operation("CAPTURE", "EXECUTED");

  test.each([
    ["a voided authorization", [authorized, operation("VOID", "VOIDED")]],
    [
      "an authorization reported as voided",
      [operation("AUTHORIZATION", "VOIDED")],
    ],
    [
      "a cancelled authorization",
      [authorized, operation("CANCEL", "EXECUTED")],
    ],
    ["a full refund", [authorized, captured, operation("REFUND", "EXECUTED")]],
    [
      "a refund in parts",
      [
        captured,
        operation("REFUND", "EXECUTED", "30000"),
        operation("REFUND", "VOIDED", "5000"),
      ],
    ],
  ] as const)("is found after %s", (_name, operations) => {
    expect(isNexiPaymentReturned(operations)).toBe(true);
  });

  // Reading any of these as returned would hide money staff still have to act on.
  test.each([
    ["nothing", []],
    ["an authorization", [authorized]],
    ["a failed void", [authorized, operation("VOID", "FAILED")]],
    ["a pending refund", [captured, operation("REFUND", "PENDING")]],
    ["a partial refund", [captured, operation("REFUND", "EXECUTED", "30000")]],
    [
      "one of two payments refunded",
      [captured, captured, operation("REFUND", "EXECUTED")],
    ],
    [
      "a payment without an amount",
      [
        { operationType: "CAPTURE", operationResult: "EXECUTED" },
        operation("REFUND", "EXECUTED"),
      ],
    ],
    ["an unknown operation", [operation("SOMETHING_NEW", "EXECUTED")]],
    ["a refund without its payment", [operation("REFUND", "VOIDED")]],
  ] as const)("is not assumed after %s", (_name, operations) => {
    expect(isNexiPaymentReturned(operations)).toBe(false);
  });

  const refund = (amount?: string) => operation("REFUND", "EXECUTED", amount);

  // Nexi keeps a refunded payment `EXECUTED`, so its result alone reads as paid.
  test.each([
    ["nothing given back", [captured], "kept"],
    ["an authorization and its capture", [authorized, captured], "kept"],
    ["a failed refund", [captured, operation("REFUND", "FAILED")], "kept"],
    [
      "a refund still running",
      [captured, operation("REFUND", "PENDING")],
      "kept",
    ],
    ["a full refund", [authorized, captured, refund()], "returned"],
    [
      "a refund made before settlement",
      [captured, operation("REFUND", "VOIDED")],
      "returned",
    ],
    ["a void", [authorized, captured, operation("VOID", "VOIDED")], "returned"],
    // Nexi documents this result as "Full or partial amount refunded".
    [
      "a capture reported as refunded",
      [
        operation("AUTHORIZATION", "EXECUTED"),
        operation("CAPTURE", "REFUNDED"),
      ],
      "partly_returned",
    ],
    [
      "a capture reported as refunded, with a smaller refund",
      [operation("CAPTURE", "REFUNDED"), refund("5000")],
      "partly_returned",
    ],
    [
      "a capture reported as refunded, with refunds of all of it",
      [
        operation("AUTHORIZATION", "EXECUTED"),
        operation("CAPTURE", "REFUNDED"),
        refund("30000"),
        refund("5000"),
      ],
      "returned",
    ],
    ["a partial refund", [captured, refund("100")], "partly_returned"],
    [
      "a refund without an amount",
      [captured, { operationType: "REFUND", operationResult: "EXECUTED" }],
      "partly_returned",
    ],
    ["a refund above the payment", [captured, refund("40000")], "returned"],
    [
      "a second payment after the first was refunded",
      [captured, refund(), captured],
      "kept",
    ],
    [
      "a second payment, with more than the first refunded",
      [captured, refund("36000"), captured],
      "partly_returned",
    ],
    [
      "a second authorization after the first was refunded",
      [captured, refund(), authorized, authorized],
      "not_captured",
    ],
    [
      "a voided authorization",
      [authorized, operation("VOID", "VOIDED")],
      "returned",
    ],
    ["an authorization", [authorized], "not_captured"],
    [
      "an authorization voided in part",
      [authorized, operation("VOID", "VOIDED", "100")],
      "not_captured",
    ],
    ["nothing", [], "not_captured"],
    [
      "a voided try next to a captured one",
      [operation("AUTHORIZATION", "VOIDED"), authorized, captured],
      "kept",
    ],
    // Whose money went back isn't certain, so staff have to look.
    [
      "a voided authorization and a capture that may be its own",
      [operation("AUTHORIZATION", "VOIDED"), captured],
      "partly_returned",
    ],
    [
      "a void that may belong to either of two payments",
      [authorized, operation("VOID", "VOIDED"), authorized, captured],
      "partly_returned",
    ],
    [
      "a refunded capture, its refund, and a second capture",
      [operation("CAPTURE", "REFUNDED"), refund(), captured],
      "partly_returned",
    ],
  ] as const)("money after %s", (_name, operations, expected) => {
    expect(summarizeKeptNexiMoney(operations, "35000")).toBe(expected);
  });

  test.each([
    ["nothing given back", [authorized, captured], undefined],
    ["a partial refund", [captured, refund("5000")], 5000],
    ["a full refund", [authorized, captured, refund()], 35_000],
    [
      "a void of the captured payment",
      [authorized, captured, operation("VOID", "VOIDED")],
      35_000,
    ],
    [
      "a partial refund and a void of the rest",
      [captured, refund("5000"), operation("VOID", "VOIDED", "30000")],
      35_000,
    ],
    [
      "a capture reported as refunded",
      [authorized, operation("CAPTURE", "REFUNDED")],
      undefined,
    ],
    [
      "a capture reported as refunded, with a smaller refund",
      [authorized, operation("CAPTURE", "REFUNDED"), refund("5000")],
      5000,
    ],
    [
      "a void of an uncaptured authorization",
      [authorized, operation("VOID", "VOIDED")],
      undefined,
    ],
  ] as const)("records as given back after %s", (_name, operations, amount) => {
    expect(summarizeNexiReturns(operations)?.amount).toBe(amount);
  });

  test("omits refundCount and lastRefundedAt when a void overrides the returned amount", () => {
    const voidOnly = summarizeNexiReturns([
      authorized,
      captured,
      operation("VOID", "VOIDED"),
    ]);
    expect(voidOnly?.amount).toBe(35_000);
    expect(voidOnly?.refundCount).toBeUndefined();
    expect(voidOnly?.lastRefundedAt).toBeUndefined();

    const partialRefundPlusVoid = summarizeNexiReturns([
      captured,
      {
        ...refund("5000"),
        operationTime: "2026-10-05T11:00:00+02:00",
      },
      operation("VOID", "VOIDED", "30000"),
    ]);
    expect(partialRefundPlusVoid?.amount).toBe(35_000);
    expect(partialRefundPlusVoid?.refundCount).toBeUndefined();
    expect(partialRefundPlusVoid?.lastRefundedAt).toBeUndefined();
  });
});
