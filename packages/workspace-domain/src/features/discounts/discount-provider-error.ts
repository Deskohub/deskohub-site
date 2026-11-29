import { Data } from "effect";

export type DiscountProviderFailureReason =
  | "malformed_configuration"
  | "provider_failure";

export class DiscountProviderError extends Data.TaggedError(
  "DiscountProviderError"
)<{
  readonly reason: DiscountProviderFailureReason;
  readonly message: string;
  readonly cause?: unknown;
}> {
  static fromCause =
    (input: {
      readonly reason: DiscountProviderFailureReason;
      readonly message: string;
    }) =>
    (cause: unknown) =>
      new DiscountProviderError({ ...input, cause });
}
