import { randomUUID } from "node:crypto";
import { getDiscountCodeRejection } from "@deskohub/workspace-domain/features/checkout/discount-code-rejection";
import { buildCheckoutPayPath } from "@/features/checkout/backend/checkout";
import type {
  ApplyDiscountCodeResult,
  ClearDiscountCodeResult,
} from "@/features/checkout/backend/checkout/pay-state-discount-code";
import type { DiscountCodeRejection } from "@/features/checkout/discount-code-rejection";
import { defaultLocale, isLocale, type Locale } from "@/features/i18n";

/**
 * The Pay state a discount-code change left as it was, with the field error
 * to show for it. Server Action arguments are client-controlled, so never
 * build a redirect path from an unvalidated locale segment.
 */
export const getDiscountCodeRejectedPayPath = (
  locale: Locale,
  payStateToken: string,
  rejection: DiscountCodeRejection
) =>
  buildCheckoutPayPath(
    isLocale(locale) ? locale : defaultLocale,
    payStateToken,
    {
      discountCodeError: rejection,
      discountCodeErrorId: randomUUID(),
    }
  );

/**
 * The field error for a code change that signed no replacement. An action
 * that returned nothing failed before any verdict on the code.
 */
export const getDiscountCodeActionRejection = (
  data:
    | ApplyDiscountCodeResult
    | ClearDiscountCodeResult
    | { readonly status: "automated_request" }
    | undefined
): DiscountCodeRejection => {
  if (data?.status === "automated_request") return "automated-request";
  return data?.status === "unavailable" ||
    data?.status === "already_attributed" ||
    data?.status === "ineligible"
    ? getDiscountCodeRejection(data)
    : "not-checked";
};
