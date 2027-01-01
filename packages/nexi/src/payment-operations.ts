import {
  isNexiRefundOperation,
  isSuccessfulNexiReturnResult,
  type NexiRefundSummary,
  readNexiMinorUnits,
  readNexiOperationTime,
  summarizeNexiRefunds,
} from "./refunds";
import type { NexiOperation, NexiPaymentMoney } from "./types";

/** Results of a payment that was refused or abandoned and moved no money. */
const declinedOperationResults = new Set([
  "DECLINED",
  "DENIED_BY_RISK",
  "DENIED",
  "THREEDS_FAILED",
  "FAILED",
  "CANCELED",
]);

/** Operation and order results that mean a payment did not go through. */
const failureOperationResults = new Set([
  ...declinedOperationResults,
  "VOIDED",
  "REFUNDED",
]);

/**
 * Results of a payment that has not reached the money yet: the customer or the
 * bank still has to finish. `AUTHORIZED` and `EXECUTED` hold or moved money.
 */
const unfinishedOperationResults = new Set(["PENDING", "THREEDS_VALIDATED"]);

const executedOperationResults = new Set(["EXECUTED"]);

const paymentOperationTypes = new Set(["AUTHORIZATION", "CAPTURE"]);

/** Whether a Nexi operation or order status is a failure result, in any case. */
export const isNexiFailureResult = (status: string | undefined) =>
  status ? failureOperationResults.has(status.toUpperCase()) : false;

/**
 * Whether the operation is a payment that failed. A refund's result describes
 * money going back, not the payment outcome: a back-office refund before
 * settlement reports `VOIDED`, which must never read as a failed payment.
 */
export const isFailedNexiPaymentOperation = (
  operation: Pick<NexiOperation, "operationType" | "operationResult">
) =>
  !isNexiRefundOperation(operation) &&
  isNexiFailureResult(operation.operationResult);

const isPaymentOperationWithResult = (
  operation: Pick<NexiOperation, "operationType" | "operationResult">,
  results: ReadonlySet<string>
) =>
  paymentOperationTypes.has(operation.operationType?.toUpperCase() ?? "") &&
  results.has(operation.operationResult?.toUpperCase() ?? "");

/**
 * The failed payment operation that says how the payment ended. A customer can
 * be declined and then leave the page on the same order, so it is the latest
 * one, or the first one while Nexi leaves out any of their times.
 */
export const findEndingNexiPaymentOperation = <
  Operation extends Pick<
    NexiOperation,
    "operationType" | "operationResult" | "operationTime"
  >,
>(
  operations: readonly Operation[]
) =>
  operations
    .filter(isFailedNexiPaymentOperation)
    .reduce<Operation | undefined>((ending, operation) => {
      if (!ending) return operation;
      const endedAt = readNexiOperationTime(ending);
      const time = readNexiOperationTime(operation);
      return endedAt !== undefined && time !== undefined && time >= endedAt
        ? operation
        : ending;
    }, undefined);

/**
 * Whether the operation is an authorization or capture that was refused or
 * abandoned, so it moved no money. A void, a refund, any other operation
 * type, and a missing or unrecognized result are not: they say money moved
 * or may still move.
 */
export const isDeclinedNexiPaymentOperation = (
  operation: Pick<NexiOperation, "operationType" | "operationResult">
) => isPaymentOperationWithResult(operation, declinedOperationResults);

/**
 * Whether the operation is an authorization or capture that holds no money: it
 * was declined, or it is known to be unfinished. Every other operation type
 * and result, a missing or unrecognized one included, may hold money.
 */
export const isMoneylessNexiPaymentOperation = (
  operation: Pick<NexiOperation, "operationType" | "operationResult">
) =>
  isDeclinedNexiPaymentOperation(operation) ||
  isPaymentOperationWithResult(operation, unfinishedOperationResults);

/**
 * Whether the operation is an authorization or capture that may hold money: it
 * neither failed nor is known to be unfinished. A missing or unrecognized
 * result counts.
 */
export const mayHoldNexiPayment = (
  operation: Pick<NexiOperation, "operationType" | "operationResult">
) =>
  paymentOperationTypes.has(operation.operationType?.toUpperCase() ?? "") &&
  !isNexiFailureResult(operation.operationResult) &&
  !isMoneylessNexiPaymentOperation(operation);

type NexiMoneyOperation = Pick<
  NexiOperation,
  "operationType" | "operationResult" | "amount"
>;

const returningOperationTypes = new Set(["REFUND", "VOID", "CANCEL"]);

const voidedOperationResults = new Set(["VOIDED"]);

const refundedOperationResults = new Set(["REFUNDED"]);

const isVoidedPayment = (operation: NexiMoneyOperation) =>
  isPaymentOperationWithResult(operation, voidedOperationResults);

/**
 * Nexi documents a payment's `REFUNDED` as "Full or partial amount refunded",
 * so it says that money went back, never how much: only the refunds' own
 * amounts do. Until they cover the payment, it may still hold money.
 */
const isRefundedPayment = (operation: NexiMoneyOperation) =>
  isPaymentOperationWithResult(operation, refundedOperationResults);

const mayStillHoldMoney = (operation: NexiMoneyOperation) =>
  mayHoldNexiPayment(operation) || isRefundedPayment(operation);

const isSuccessfulReturn = (operation: NexiMoneyOperation) =>
  returningOperationTypes.has(operation.operationType?.toUpperCase() ?? "") &&
  isSuccessfulNexiReturnResult(operation.operationResult);

/** NaN once an amount is missing, so it compares as neither more nor less. */
const sumAmounts = (operations: readonly NexiMoneyOperation[]) =>
  operations.reduce(
    (sum, { amount }) => sum + (readNexiMinorUnits(amount) ?? Number.NaN),
    0
  );

const isExecutedPayment = (operation: NexiMoneyOperation) =>
  isPaymentOperationWithResult(operation, executedOperationResults);

const wasExecutedPayment = (operation: NexiMoneyOperation) =>
  isExecutedPayment(operation) || isRefundedPayment(operation);

/**
 * What the order's payments still hold and what went back, by operation type.
 * A capture takes the money its authorization held, so the two never add up.
 * Nexi can report one return twice: as its own operation and as the result of
 * the payment it undid.
 */
const readNexiMoney = (operations: readonly NexiMoneyOperation[]) => {
  const totalOf = (
    type: string,
    counts: (operation: NexiMoneyOperation) => boolean
  ) =>
    sumAmounts(
      operations.filter(
        (operation) =>
          operation.operationType?.toUpperCase() === type && counts(operation)
      )
    );
  const undoneCapture = totalOf("CAPTURE", isVoidedPayment);
  return {
    anyPayment: operations.some(({ operationType }) =>
      paymentOperationTypes.has(operationType?.toUpperCase() ?? "")
    ),
    holdsNone: !operations.some(mayStillHoldMoney),
    anyReturn: operations.some(
      (operation) =>
        isSuccessfulReturn(operation) ||
        isVoidedPayment(operation) ||
        isRefundedPayment(operation)
    ),
    heldAuthorization: totalOf("AUTHORIZATION", mayStillHoldMoney),
    heldCapture: totalOf("CAPTURE", mayStillHoldMoney),
    captured: Math.max(
      totalOf("AUTHORIZATION", wasExecutedPayment),
      totalOf("CAPTURE", wasExecutedPayment) + undoneCapture
    ),
    returned: sumAmounts(operations.filter(isSuccessfulReturn)),
    refunded: totalOf("REFUND", isSuccessfulReturn),
    undoneAuthorization: totalOf("AUTHORIZATION", isVoidedPayment),
    undoneCapture,
    refundedPayments: Math.max(
      totalOf("AUTHORIZATION", isRefundedPayment),
      totalOf("CAPTURE", isRefundedPayment)
    ),
  };
};

type NexiMoney = ReturnType<typeof readNexiMoney>;

const isEverythingReturned = (money: NexiMoney) => {
  // A return without its payment can't say what is left of that payment.
  if (!(money.anyReturn && money.anyPayment)) return false;
  if (money.holdsNone) return true;
  // What went back beyond the payments whose own result already says so.
  const alsoReturned = Math.max(
    0,
    money.returned - Math.max(money.undoneAuthorization, money.undoneCapture)
  );
  return (
    alsoReturned >= money.heldCapture &&
    Math.max(alsoReturned, money.undoneCapture) >= money.heldAuthorization
  );
};

/**
 * Whether everything the order's payments held went back to the cardholder,
 * by a void or by refunds that cover it. Anything missing, unfinished or
 * unrecognized reads as not returned.
 */
export const isNexiPaymentReturned = (
  operations: readonly NexiMoneyOperation[]
) => isEverythingReturned(readNexiMoney(operations));

/** The most that may have gone back out of the captured money. */
const mostReturnedOfCaptured = (money: NexiMoney) =>
  money.returned +
  money.undoneCapture +
  money.refundedPayments +
  // An undone authorization took this money along unless another one held it.
  (money.heldAuthorization >= money.captured ? 0 : money.undoneAuthorization);

/**
 * Nexi keeps a refunded payment's result `EXECUTED`, so that result alone never
 * says the payment is still paid.
 */
export const summarizeKeptNexiMoney = (
  operations: readonly NexiMoneyOperation[],
  expectedAmount: string
): NexiPaymentMoney => {
  const money = readNexiMoney(operations);
  if (!money.anyReturn) {
    return operations.some(isExecutedPayment) ? "kept" : "not_captured";
  }
  if (isEverythingReturned(money)) return "returned";
  if (
    money.captured - mostReturnedOfCaptured(money) >=
    Number(expectedAmount)
  ) {
    return "kept";
  }
  return money.anyPayment &&
    money.captured - Math.max(money.refunded, money.undoneCapture) <= 0
    ? "not_captured"
    : "partly_returned";
};

/**
 * The money that went back out of an order's captured payments. A void isn't a
 * refund operation, so it only counts once nothing of the payment is left.
 */
export const summarizeNexiReturns = (
  operations: readonly NexiOperation[]
): NexiRefundSummary | undefined => {
  const refunds = summarizeNexiRefunds(operations);
  const { captured } = readNexiMoney(operations);
  if (
    !(captured > (refunds?.amount ?? 0)) ||
    !isNexiPaymentReturned(operations)
  ) {
    return refunds;
  }
  // A void return (alone or combined with a partial refund) is not a single
  // provider-timestamped REFUND operation, so omit refundCount and lastRefundedAt.
  return { operationIds: refunds?.operationIds ?? [], amount: captured };
};
