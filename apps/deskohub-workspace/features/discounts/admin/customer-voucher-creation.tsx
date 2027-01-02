"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { m } from "@/features/administration/i18n";
import {
  AdminUnsavedChangesScopeProvider,
  useAdminUnsavedChangesScope,
} from "@/features/administration/use-admin-unsaved-changes";
import { getLocalizedPagePath } from "@/features/i18n/routing";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/shared/components/ui/dialog";
import { useAllowNextUnload } from "@/shared/components/unsaved-changes-guard";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { CreateVoucherForm } from "./admin-tables";
import { discountDialogFrame } from "./creation-dialogs";
import type { AdminCustomerProfile } from "./discount-administration.service";

type VoucherCustomer = Pick<
  AdminCustomerProfile["customer"],
  "displayName" | "id"
>;

export function CustomerVoucherCreationForm({
  completion,
  customer,
}: {
  readonly completion: "back" | "customer";
  readonly customer: VoucherCustomer;
}) {
  const router = useRouter();
  const locale = useRouteLocale();
  const allowNextUnload = useAllowNextUnload();
  const [navigatingAway, setNavigatingAway] = useState(false);

  return (
    <div inert={navigatingAway}>
      <CreateVoucherForm
        customer={customer}
        onCreated={() => {
          setNavigatingAway(true);
          allowNextUnload();
          if (completion === "back") router.back();
          else
            router.replace(
              getLocalizedPagePath(
                locale,
                "/[locale]/admin/customers/[customerId]",
                { customerId: customer.id }
              )
            );
        }}
      />
    </div>
  );
}

export function CustomerVoucherCreationDialog({
  customer,
}: {
  readonly customer: VoucherCustomer;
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
              {m.discountsCustomerVoucherCreateTitle(
                { customerName: customer.displayName },
                { locale }
              )}
            </DialogTitle>
            <DialogDescription>
              {m.discountsCustomerVoucherCreateDescription({}, { locale })}
            </DialogDescription>
          </DialogHeader>
          <div className="mt-5">
            <CustomerVoucherCreationForm
              completion="back"
              customer={customer}
            />
          </div>
        </DialogContent>
      </Dialog>
    </AdminUnsavedChangesScopeProvider>
  );
}
