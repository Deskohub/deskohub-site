import type { Effect } from "effect";
import {
  DiscountAdminAudienceError,
  DiscountAdminConflictError,
  type DiscountAdminConflictReason,
  DiscountAdminServiceDatesError,
} from "./discount-administration.service";
import {
  type DiscountAdminMissingResource,
  DiscountAdminNotFoundError,
} from "./discount-administration-errors";
import type { executeDiscountAdminMutation } from "./execute-discount-admin-mutation";

const notFoundCodes = {
  discount: "discount-not-found",
  "discount code": "discount-code-not-found",
  voucher: "voucher-not-found",
  "Dotypos customer": "dotypos-customer-not-found",
  "Dotypos discount group": "dotypos-discount-group-not-found",
  "code audience membership": "code-audience-membership-not-found",
  "voucher audience membership": "voucher-audience-membership-not-found",
} as const satisfies Record<DiscountAdminMissingResource["kind"], string>;

const finalAudienceCustomerCodes = {
  "discount-code": "code-final-audience-customer",
  voucher: "voucher-final-audience-customer",
} as const;

/**
 * The stable code of each discount mutation failure an operator can act on.
 * A conflict's code is its reason.
 */
export type DiscountOperationFailureCode =
  | (typeof notFoundCodes)[keyof typeof notFoundCodes]
  | (typeof finalAudienceCustomerCodes)[keyof typeof finalAudienceCustomerCodes]
  | DiscountAdminConflictReason
  | "service-dates-invalid";

/** A failure of the discount mutation itself. */
export type DiscountMutationFailure = Effect.Error<
  ReturnType<typeof executeDiscountAdminMutation>
>;

/** A discount mutation the administration refused, and why. */
export type DiscountMutationRefusal = {
  readonly kind: "not-found" | "conflict";
  readonly code: DiscountOperationFailureCode;
  /** The domain error's English message. */
  readonly message: string;
};

/**
 * Why the administration refused a discount mutation, with a stable code, or
 * `undefined` for a failure the operator can't act on, such as an
 * unavailable dependency. A refused audience removal and refused service
 * dates are conflicts, as the administration API has always answered them.
 */
export const discountMutationRefusal = (
  cause: unknown
): DiscountMutationRefusal | undefined => {
  if (cause instanceof DiscountAdminNotFoundError) {
    return {
      kind: "not-found",
      code: notFoundCodes[cause.resource.kind],
      message: cause.message,
    };
  }
  if (cause instanceof DiscountAdminAudienceError) {
    return {
      kind: "conflict",
      code: finalAudienceCustomerCodes[cause.promotionKind],
      message: cause.message,
    };
  }
  if (cause instanceof DiscountAdminConflictError) {
    return { kind: "conflict", code: cause.reason, message: cause.message };
  }
  if (cause instanceof DiscountAdminServiceDatesError) {
    return {
      kind: "conflict",
      code: "service-dates-invalid",
      message: cause.message,
    };
  }
  return undefined;
};
