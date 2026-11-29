import { Data } from "effect";

export class MobileUpdateFailure extends Data.TaggedError(
  "MobileUpdateFailure"
)<{
  readonly statusCode: number;
  readonly publicMessage: string;
  /** A stable, machine-readable reason a client can branch on. */
  readonly code?: string;
  readonly cause?: unknown;
}> {
  static internal = (publicMessage: string) => (cause: unknown) =>
    new MobileUpdateFailure({
      statusCode: 500,
      publicMessage,
      cause,
    });

  static unavailable =
    (publicMessage: string, code: string) => (cause: unknown) =>
      new MobileUpdateFailure({
        statusCode: 503,
        publicMessage,
        code,
        cause,
      });
}
