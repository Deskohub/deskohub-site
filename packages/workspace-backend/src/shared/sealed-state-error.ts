import { Data, Predicate } from "effect";

const sealedStateTokenErrorTag = "SealedStateTokenError";

/**
 * Sealed state that can't be sealed or opened. `code` tells the cause apart:
 * the key ring is missing or invalid, the token is malformed, tampered with,
 * sealed for another purpose or with a key the ring doesn't hold, or expired.
 */
export class SealedStateTokenError extends Data.TaggedError(
  sealedStateTokenErrorTag
)<{
  readonly code:
    | "missing-secret"
    | "invalid-secret"
    | "invalid-token"
    | "unknown-kid"
    | "expired";
  readonly message: string;
  readonly cause?: unknown;
}> {
  static readonly _tag = sealedStateTokenErrorTag;
}

const rejectedTokenCodes: ReadonlySet<unknown> = new Set<
  SealedStateTokenError["code"]
>(["invalid-token", "unknown-kid", "expired"]);

/**
 * Whether a caller's sealed token was rejected, rather than the key ring
 * failing: the token is malformed, someone else's or expired. It reads the
 * token errors that repeat this code, the Pay state's and the advertised
 * price's, too.
 */
export const isRejectedToken = <E>(failure: E) =>
  (Predicate.isTagged(failure, sealedStateTokenErrorTag) ||
    Predicate.isTagged(failure, "PayStateTokenError") ||
    Predicate.isTagged(failure, "AdvertisedPriceStateTokenError")) &&
  Predicate.hasProperty(failure, "code") &&
  rejectedTokenCodes.has(failure.code);

const sealedStateTooLargeErrorTag = "SealedStateTooLargeError";

/** The sealed token would be longer than its kind of state allows. */
export class SealedStateTooLargeError extends Data.TaggedError(
  sealedStateTooLargeErrorTag
)<{
  readonly maxTokenLength: number;
  readonly tokenLength: number;
}> {
  static readonly _tag = sealedStateTooLargeErrorTag;
}
