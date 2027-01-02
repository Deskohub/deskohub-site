"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { Locale } from "@/features/i18n";
import { useClientReady } from "@/shared/browser/use-client-ready";
import { PageForm } from "@/shared/components/page-form";
import { Button } from "@/shared/components/ui/button";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import { recordFioManualRefund } from "./fio-refund-action";
import { m } from "./i18n";

export function FioRefundForm({
  instruction,
  locale,
  settlementId,
}: {
  readonly instruction: string;
  readonly locale: Locale;
  readonly settlementId: string;
}) {
  const isReady = useClientReady();
  const router = useRouter();
  const [error, setError] = useState<string>();
  const { execute, isExecuting } = useWorkspaceAction(recordFioManualRefund, {
    onSuccess: () => router.refresh(),
    onError: ({ error: actionError }) => {
      setError(
        actionError.serverError ??
          m.administrationFioRefundFailed({}, { locale })
      );
      if (actionError.serverError) router.refresh();
    },
  });

  return (
    <PageForm
      className="mt-4 space-y-2 border-t border-navy-blue/10 pt-3"
      onSubmit={(event) => {
        event.preventDefault();
        setError(undefined);
        execute({ settlementId });
      }}
    >
      <p className="text-sm">{instruction}</p>
      <Button
        disabled={!isReady || isExecuting}
        size="sm"
        type="submit"
        variant="secondary"
      >
        {m.administrationFioRefundRecord({}, { locale })}
      </Button>
      <p aria-live="polite" className="text-sm text-burned-orange-ink">
        {error}
      </p>
    </PageForm>
  );
}
