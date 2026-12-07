import { getUnprefixedRoutePath } from "@deskohub/i18n/locale-routing";
import type { DiscountAdminMutation } from "@deskohub/workspace-domain/features/discounts/admin/contracts";

type CalendarDiscountSourceMutation =
  | {
      readonly kind: "create-discount" | "delete-discount" | "update-discount";
    }
  | {
      readonly kind: "create-code" | "create-customer-code";
      readonly discount: { readonly kind: "existing" | "new" };
    }
  | {
      readonly kind: Exclude<
        DiscountAdminMutation["kind"],
        | "create-code"
        | "create-customer-code"
        | "create-discount"
        | "delete-discount"
        | "update-discount"
      >;
    };

/** Whether a discount mutation changed the calendar's discount source. */
export const discountMutationChangesCalendarSource = (
  input: CalendarDiscountSourceMutation
): boolean => {
  switch (input.kind) {
    case "create-discount":
    case "update-discount":
    case "delete-discount":
      return true;
    case "create-code":
    case "create-customer-code":
      return input.discount.kind === "new";
    default:
      return false;
  }
};

const customerPage = (customerId: string) =>
  getUnprefixedRoutePath("/[locale]/admin/customers/[customerId]", {
    customerId,
  });

/**
 * The administration pages, without a locale prefix, that a discount mutation
 * made stale: the customer page it added a customer's own code or voucher to.
 */
export const discountMutationStalePages = (input: DiscountAdminMutation) => {
  if (input.kind === "create-customer-code") {
    return [customerPage(input.customerId)];
  }
  if (input.kind === "create-customer-voucher") {
    return [customerPage(input.voucher.customerId)];
  }
  return [];
};
