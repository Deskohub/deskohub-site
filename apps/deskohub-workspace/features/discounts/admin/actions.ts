"use server";

import { Effect, Layer } from "effect";
import { administrationRpcChange } from "@/features/admin-cli/administration-action-record.server";
import { m } from "@/features/administration/i18n";
import { defineAdministrationAction } from "@/features/administrators/server/administration-request.server";
import type { Locale } from "@/features/i18n";
import type { WorkspaceActionFailureCopy } from "@/shared/backend/workspace-action";
import {
  type DiscountAdminMutation,
  discountAdminMutationStandardSchema,
} from "./contracts";
import {
  mutateDiscounts,
  mutateDiscountsFromBackend,
} from "./discount-admin-transport.server";
import { discountOperationSettlements } from "./discount-operations.service";
import { getDiscountMutationFailureMessage } from "./mutation-error-message";

const failureCopy: WorkspaceActionFailureCopy = {
  timeout: m.discountsActionTimedOut,
  unexpected: m.discountsActionFailedUnexpectedly,
};

const discountAdminMutationNotices = {
  "create-discount": m.discountsNoticeDiscountCreated,
  "update-discount": m.discountsNoticeDiscountUpdated,
  "delete-discount": m.discountsNoticeDiscountDeleted,
  "create-code": m.discountsNoticeCodeCreated,
  "create-customer-code": m.discountsNoticeCustomerCodeCreated,
  "update-code": m.discountsNoticeCodeUpdated,
  "delete-code": m.discountsNoticeCodeDeleted,
  "add-code-customer": m.discountsNoticeCodeCustomerAdded,
  "remove-code-customer": m.discountsNoticeCodeCustomerRemoved,
  "make-code-unrestricted": m.discountsNoticeCodeMadeUnrestricted,
  "create-voucher": m.discountsNoticeVoucherCreated,
  "create-customer-voucher": m.discountsNoticeCustomerVoucherCreated,
  "update-voucher": m.discountsNoticeVoucherUpdated,
  "delete-voucher": m.discountsNoticeVoucherDeleted,
  "add-voucher-customer": m.discountsNoticeVoucherCustomerAdded,
  "remove-voucher-customer": m.discountsNoticeVoucherCustomerRemoved,
  "make-voucher-unrestricted": m.discountsNoticeVoucherMadeUnrestricted,
  "set-customer-discount-group": m.discountsNoticeCustomerDiscountGroupUpdated,
} satisfies Record<
  DiscountAdminMutation["kind"],
  typeof m.discountsNoticeDiscountCreated
>;

const toActionResult = (
  { kind }: DiscountAdminMutation,
  {
    createdDiscountId,
  }: Effect.Success<ReturnType<typeof mutateDiscountsFromBackend>>,
  locale: Locale
) => ({
  ...(createdDiscountId && { createdDiscountId }),
  notice: discountAdminMutationNotices[kind]({}, { locale }),
});

const { refreshes, revalidates } = discountOperationSettlements.mutateDiscounts;

const discountAdminMutationAction = defineAdministrationAction(
  {
    operation: "discount-administration.mutate",
    change: (mutation) =>
      administrationRpcChange("AdminDiscounts.mutate", { mutation }),
    failureCopy,
    schema: discountAdminMutationStandardSchema,
    capabilities: Layer.empty,
    publicFailure: getDiscountMutationFailureMessage,
    installed: (input, { locale }, client) =>
      mutateDiscountsFromBackend(client, input).pipe(
        Effect.map((result) => toActionResult(input, result, locale))
      ),
    refreshes,
    revalidates,
  },
  (input, { locale }) =>
    mutateDiscounts(locale, input).pipe(
      Effect.map((result) => toActionResult(input, result, locale))
    )
);

export const mutateDiscountAdmin: typeof discountAdminMutationAction = async (
  ...args: Parameters<typeof discountAdminMutationAction>
) => {
  "use server";
  return await discountAdminMutationAction(...args);
};
