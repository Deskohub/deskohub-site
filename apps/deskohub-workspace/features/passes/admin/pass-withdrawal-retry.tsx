"use client";

import type { ReactNode } from "react";
import {
  useWithdrawalRetryMessage,
  WithdrawalRetryNotice,
} from "@/features/administration/withdrawal-retry";
import type { Locale } from "@/features/i18n";
import type { OrderId } from "@/features/order";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import { retryAdministrationPassWithdrawal } from "./pass-withdrawal-action";

/** Runs the pass withdrawal's settlement now and says how the run went. */
export function PassWithdrawalRetry({
  children,
  locale,
  passId,
}: {
  readonly children: ReactNode;
  readonly locale: Locale;
  readonly passId: OrderId;
}) {
  const { callbacks, clearMessage, message } =
    useWithdrawalRetryMessage(locale);
  const { execute, isExecuting } = useWorkspaceAction(
    retryAdministrationPassWithdrawal,
    callbacks
  );

  return (
    <WithdrawalRetryNotice
      isRetrying={isExecuting}
      locale={locale}
      message={message}
      onRetry={() => {
        clearMessage();
        execute({ passId });
      }}
    >
      {children}
    </WithdrawalRetryNotice>
  );
}
