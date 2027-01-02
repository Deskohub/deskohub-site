"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { flushSync } from "react-dom";
import { m } from "@/features/administration/i18n";
import {
  AdminUnsavedChangesScopeProvider,
  useAdminUnsavedChangesScope,
} from "@/features/administration/use-admin-unsaved-changes";
import { getLocalizedPagePath } from "@/features/i18n/routing";
import { Button } from "@/shared/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/shared/components/ui/dialog";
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
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const close = () => {
    if (completion === "back") router.back();
    else
      router.replace(
        getLocalizedPagePath(locale, "/[locale]/admin/customers/[customerId]", {
          customerId: customer.id,
        })
      );
  };

  if (savedNotice) {
    return (
      <output
        aria-live="polite"
        className="block rounded-xl bg-aquamarine-green/12 px-4 py-4 text-aquamarine-ink"
      >
        <p className="font-semibold">{savedNotice}</p>
        <Button
          className="mt-4"
          onClick={close}
          type="button"
          variant="secondary"
          wrap
        >
          {m.discountsCancel({}, { locale })}
        </Button>
      </output>
    );
  }

  return (
    <CreateVoucherForm
      customer={customer}
      onCreated={(notice) => {
        // Show the saved state synchronously so if another dirty editor cancels
        // `router.back()`, this dialog stays unlocked and shows what was saved.
        flushSync(() => setSavedNotice(notice));
        close();
      }}
    />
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
            if (!confirmDiscard()) return;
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
