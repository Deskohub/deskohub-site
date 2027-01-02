import { Predicate } from "effect";

/** The attempt had already released the customer's earlier booking. */
export type EarlierBookingRelease = { readonly earlierBookingReleased?: true };

/** The release mark that a failure or result carries, if any. */
export const earlierBookingReleaseOf = <Value>(
  value: Value
): EarlierBookingRelease =>
  Predicate.hasProperty(value, "earlierBookingReleased") &&
  value.earlierBookingReleased === true
    ? { earlierBookingReleased: true }
    : {};

/**
 * An empty object with the answer's prototype. For an error it is a native
 * error, because the log censor redacts any other object.
 */
const sameKindOf = <Answer extends object>(answer: Answer) =>
  Object.setPrototypeOf(
    answer instanceof Error ? new Error() : {},
    Object.getPrototypeOf(answer)
  );

/**
 * The answer with the release mark of `from`, if it has one. The mark goes on
 * a copy: requests that wait for one lookup can fail with the same error, and
 * only one of them may have released a booking. The answer's type stays as it
 * is: `earlierBookingReleaseOf` reads the mark.
 */
export const carryEarlierBookingRelease =
  <From>(from: From) =>
  <Answer extends object>(answer: Answer): Answer =>
    earlierBookingReleaseOf(from).earlierBookingReleased
      ? Object.defineProperties(sameKindOf(answer), {
          ...Object.getOwnPropertyDescriptors(answer),
          // V8 can't read a copied `stack` property, so its text is copied.
          ...("stack" in answer && {
            stack: { value: answer.stack, configurable: true, writable: true },
          }),
          earlierBookingReleased: { value: true, enumerable: true },
        })
      : answer;

/**
 * Whether the selection itself is taken, so sending it again can't book it.
 * After any other failure it may.
 */
export const isSelectionTaken = <Failure>(failure: Failure) =>
  Predicate.isTagged(failure, "WorkspaceTableUnavailableError") ||
  Predicate.isTagged(failure, "TableAssignmentUnavailableError");
