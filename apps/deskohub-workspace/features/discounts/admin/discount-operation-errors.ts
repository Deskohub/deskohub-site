import {
  type AdministrationOperationError,
  OperationConflict,
  OperationNotFound,
  OperationUnavailable,
} from "@deskohub/workspace-admin-api";
import {
  type DiscountMutationFailure,
  type DiscountMutationRefusal,
  discountMutationRefusal,
} from "@deskohub/workspace-backend/features/discounts/admin/discount-mutation-refusal";
import { Predicate } from "effect";
import type { AdministratorGrantReadFailure } from "@/features/administration/operation-port";

export type {
  DiscountMutationFailure,
  DiscountOperationFailureCode,
} from "@deskohub/workspace-backend/features/discounts/admin/discount-mutation-refusal";

const portErrorTags = [
  "OperationUnauthorized",
  "OperationInputInvalid",
  "OperationConflict",
  "OperationNotFound",
  "OperationUnavailable",
  "OperationInProgress",
] as const;

const isPortError = (
  cause:
    | DiscountMutationFailure
    | AdministratorGrantReadFailure
    | AdministrationOperationError
): cause is AdministrationOperationError =>
  portErrorTags.some((tag) => Predicate.isTagged(cause, tag));

/** The port error of a refused discount mutation, keeping its cause. */
export const toRefusedDiscountOperationError = (
  refusal: Omit<DiscountMutationRefusal, "code"> & { readonly code: string },
  cause: unknown
): AdministrationOperationError =>
  refusal.kind === "not-found"
    ? new OperationNotFound({
        code: refusal.code,
        message: refusal.message,
        cause,
      })
    : new OperationConflict({
        code: refusal.code,
        message: refusal.message,
        cause,
      });

/** An unavailable dependency, as the administration API answers one. */
export const discountOperationUnavailable = (cause: unknown) =>
  new OperationUnavailable({
    code: "service-unavailable",
    message: "The administration API is temporarily unavailable.",
    cause,
  });

/**
 * Maps a discount mutation failure to its port category with a stable code.
 * The message stays the domain error's English message, which the
 * administration API answers with. Any failure the operator can't act on is
 * an unavailable dependency. Port errors pass through unchanged.
 */
export const toDiscountOperationError = (
  cause:
    | DiscountMutationFailure
    | AdministratorGrantReadFailure
    | AdministrationOperationError
): AdministrationOperationError => {
  if (isPortError(cause)) return cause;
  const refusal = discountMutationRefusal(cause);
  return refusal === undefined
    ? discountOperationUnavailable(cause)
    : toRefusedDiscountOperationError(refusal, cause);
};
