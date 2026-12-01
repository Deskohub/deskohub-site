import "server-only";

import {
  DiscountMutationSettlement as BackendDiscountMutationSettlement,
  DiscountOperations as BackendDiscountOperations,
  type DiscountOperationRegistry,
} from "@deskohub/workspace-backend/features/discounts/admin/discount-operations.service";
import { Layer } from "effect";
import { administrationHref } from "@/features/administration/administration-href";
import {
  type OperationSettlements,
  startOperationSettlement,
} from "@/features/administration/administration-operation-settlement";
import { AccountRoleGrants } from "@/features/administrators/backend/account-role-grants.service";
import { startCalendarDiscountSourceRefresh } from "./calendar-discount-source-maintenance.server";
import type { DiscountAdminMutation } from "./contracts";
import { DiscountAdministration } from "./discount-administration.service";

export { DiscountRequestLedger } from "@deskohub/workspace-backend/features/discounts/admin/discount-operations.service";

/** The customer pages a mutation adds a customer's own code or voucher to. */
const mutatedCustomerPages = (input: DiscountAdminMutation) => {
  if (input.kind === "create-customer-code") {
    return [
      administrationHref("/[locale]/admin/customers/[customerId]", {
        customerId: input.customerId,
      }),
    ];
  }
  if (input.kind === "create-customer-voucher") {
    return [
      administrationHref("/[locale]/admin/customers/[customerId]", {
        customerId: input.voucher.customerId,
      }),
    ];
  }
  return [];
};

/**
 * What a successful discount mutation made stale: the calendar's discount
 * source when the mutation changed it, and the customer page it added a
 * customer's own code or voucher to.
 */
export const discountOperationSettlements = {
  mutateDiscounts: {
    refreshes: startCalendarDiscountSourceRefresh,
    revalidates: mutatedCustomerPages,
  },
} satisfies OperationSettlements<DiscountOperationRegistry>;

/** Discount mutation settlement through the Next.js caches. */
export class DiscountMutationSettlement extends BackendDiscountMutationSettlement {
  static Live = Layer.succeed(this, {
    start: (mutation) =>
      startOperationSettlement(
        discountOperationSettlements.mutateDiscounts,
        mutation
      ),
  });
}

/** The discount operation port, wired to the workspace app's adapters. */
export class DiscountOperations extends BackendDiscountOperations {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(AccountRoleGrants.Live, DiscountAdministration.Live)
    )
  );
}
