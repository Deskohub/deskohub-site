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

/** Copies the release mark of `from`, if it has one, onto an answer to it. */
export const carryEarlierBookingRelease =
  <From>(from: From) =>
  <Answer extends object>(answer: Answer): Answer & EarlierBookingRelease =>
    Object.assign(answer, earlierBookingReleaseOf(from));

/**
 * Whether the selection itself is taken, so sending it again can't book it.
 * After any other failure it may.
 */
export const isSelectionTaken = <Failure>(failure: Failure) =>
  Predicate.isTagged(failure, "WorkspaceTableUnavailableError") ||
  Predicate.isTagged(failure, "TableAssignmentUnavailableError");
