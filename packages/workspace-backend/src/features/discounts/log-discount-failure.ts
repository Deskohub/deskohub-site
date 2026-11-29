import { Effect } from "effect";

export const logDiscountFailure = (input: {
  readonly cause: { readonly _tag: string };
  readonly operation: string;
  readonly provider: string;
  readonly reason: string;
}) =>
  Effect.logError("Discount provider resolution failed", {
    cause: input.cause,
  }).pipe(
    Effect.annotateLogs({
      discountBoundary: "resolution",
      discountProvider: input.provider,
      discountOperation: input.operation,
      discountErrorTag: input.cause._tag,
      discountErrorReason: input.reason,
    })
  );
