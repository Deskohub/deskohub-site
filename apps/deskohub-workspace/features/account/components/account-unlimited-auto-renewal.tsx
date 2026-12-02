"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { AccountUnlimitedAutoRenewal } from "@/features/account/account-unlimited-passes.server";
import { cancelAccountUnlimitedAutoRenewal } from "@/features/account/unlimited-auto-renewal-actions";
import { type Locale, m } from "@/features/i18n";
import type { OrderId } from "@/features/order";
import { Button } from "@/shared/components/ui/button";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";

export function AccountUnlimitedAutoRenewalControls({
  autoRenewal,
  locale,
  orderId,
}: {
  readonly autoRenewal: Exclude<
    AccountUnlimitedAutoRenewal,
    { readonly status: "unavailable" }
  >;
  readonly locale: Locale;
  readonly orderId: OrderId;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const { execute, hasErrored, isPending, result } = useWorkspaceAction(
    cancelAccountUnlimitedAutoRenewal,
    {
      onSuccess: ({ data }) => {
        if (data.status === "cancelled") {
          setConfirming(false);
          router.refresh();
        }
      },
    }
  );
  const pendingRenewal =
    autoRenewal.status === "pending" && result.data?.status !== "cancelled"
      ? autoRenewal
      : undefined;
  const failed = hasErrored || result.data?.status === "unavailable";

  return (
    <div className="space-y-3 border-t border-line-muted px-5 py-4 @xl:px-6">
      <h5 className="font-semibold">
        {m.accountUnlimitedAutoRenewalTitle({}, { locale })}
      </h5>
      <div className="space-y-1 text-sm" role="status">
        {pendingRenewal ? (
          <p className="font-semibold">
            {m.accountUnlimitedAutoRenewalPlan(
              {
                date: pendingRenewal.nextRenewalOn,
                amount: pendingRenewal.amount,
              },
              { locale }
            )}
          </p>
        ) : (
          <p className="font-semibold">
            {m.accountUnlimitedAutoRenewalStopped({}, { locale })}
          </p>
        )}
      </div>
      <div>
        <p className="text-sm text-muted-foreground">
          {m.accountUnlimitedAutoRenewalScope({}, { locale })}
        </p>
        {pendingRenewal && !confirming && (
          <Button
            className="mt-3"
            onClick={() => setConfirming(true)}
            size="sm"
            type="button"
            variant="secondary"
            wrap
          >
            {m.accountUnlimitedAutoRenewalCancel({}, { locale })}
          </Button>
        )}
        {pendingRenewal && confirming && (
          <div className="mt-3 space-y-2 rounded-xl border border-line-muted bg-surface-muted p-3">
            <p className="text-sm text-muted-foreground-strong">
              {m.accountUnlimitedAutoRenewalConfirmPrompt({}, { locale })}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                onClick={() => execute({ orderId })}
                pending={isPending}
                size="sm"
                type="button"
                variant="secondary"
                wrap
              >
                {m.accountUnlimitedAutoRenewalConfirm({}, { locale })}
              </Button>
              <Button
                disabled={isPending}
                onClick={() => setConfirming(false)}
                size="sm"
                type="button"
                variant="ghost"
                wrap
              >
                {m.accountUnlimitedAutoRenewalKeep({}, { locale })}
              </Button>
            </div>
          </div>
        )}
        <div
          className="text-sm text-account-danger [&:not(:empty)]:mt-2"
          role="alert"
        >
          {pendingRenewal &&
            !isPending &&
            failed &&
            (result.serverError ??
              m.accountUnlimitedAutoRenewalError({}, { locale }))}
        </div>
      </div>
    </div>
  );
}
