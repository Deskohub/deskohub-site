"use client";

import { useRouter } from "next/navigation";
import { m } from "@/features/administration/i18n";
import {
  AdminUnsavedChangesScopeProvider,
  useAdminUnsavedChangesScope,
} from "@/features/administration/use-admin-unsaved-changes";
import type { DotyposCustomerId } from "@/features/reservation/dotypos-customer";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/shared/components/ui/dialog";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { discountDialogFrame } from "./creation-dialogs";
import { CustomerDiscountCodeCreationForm } from "./customer-code-creation";
import type { AdminDiscount } from "./discount-administration.service";

export function CustomerDiscountCodeCreationDialog({
  customerId,
  customerName,
  discounts,
}: {
  readonly customerId: DotyposCustomerId;
  readonly customerName: string;
  readonly discounts: readonly Pick<AdminDiscount, "id" | "labels">[];
}) {
  const router = useRouter();
  const locale = useRouteLocale();
  const { scope, confirmDiscard } = useAdminUnsavedChangesScope();

  return (
    <AdminUnsavedChangesScopeProvider value={scope}>
      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            if (!confirmDiscard({ allowNextTraverse: true })) return;
            router.back();
          }
        }}
        open
      >
        <DialogContent {...discountDialogFrame} locale={locale}>
          <DialogHeader>
            <DialogTitle>
              {m.discountsCustomerCodeCreateTitle({ customerName }, { locale })}
            </DialogTitle>
            <DialogDescription>
              {m.discountsCustomerCodeCreateDescription({}, { locale })}
            </DialogDescription>
          </DialogHeader>
          <div className="mt-5">
            <CustomerDiscountCodeCreationForm
              completion="back"
              customerId={customerId}
              customerName={customerName}
              discounts={discounts}
            />
          </div>
        </DialogContent>
      </Dialog>
    </AdminUnsavedChangesScopeProvider>
  );
}
