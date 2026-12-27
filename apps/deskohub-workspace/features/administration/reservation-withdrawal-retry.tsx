"use client";

import type { AdministrationWorkspaceReservationIdType } from "@deskohub/workspace-admin-api";
import type { ReactNode } from "react";
import type { Locale } from "@/features/i18n";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import { settleAdministrationReservationWithdrawal } from "./actions";
import {
  useWithdrawalRetryMessage,
  WithdrawalRetryNotice,
} from "./withdrawal-retry";

/**
 * Runs the withdrawal's settlement now, once an administrator fixed what made
 * a step fail, and says how the run went.
 */
export function ReservationWithdrawalRetry({
  children,
  locale,
  reservationId,
}: {
  readonly children: ReactNode;
  readonly locale: Locale;
  readonly reservationId: AdministrationWorkspaceReservationIdType;
}) {
  const { callbacks, clearMessage, message } =
    useWithdrawalRetryMessage(locale);
  const { execute, isExecuting } = useWorkspaceAction(
    settleAdministrationReservationWithdrawal,
    callbacks
  );

  return (
    <WithdrawalRetryNotice
      isRetrying={isExecuting}
      locale={locale}
      message={message}
      onRetry={() => {
        clearMessage();
        execute({ reservationId });
      }}
    >
      {children}
    </WithdrawalRetryNotice>
  );
}
