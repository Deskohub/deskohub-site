"use client";

import type { AdministrationWithdrawalRetryResultType } from "@deskohub/workspace-admin-api";
import { useRouter } from "next/navigation";
import { type ReactNode, useState } from "react";
import type { Locale } from "@/features/i18n";
import { Button } from "@/shared/components/ui/button";
import { m } from "./i18n";
import { AdministrationAlert } from "./notice";

type RetryOutcome = AdministrationWithdrawalRetryResultType["outcome"];

const outcomeMessage = {
  settled: m.administrationWithdrawalRetrySettled,
  failed: m.administrationWithdrawalRetryFailed,
  in_progress: m.administrationWithdrawalRetryInProgress,
  already_settled: m.administrationWithdrawalRetryAlreadySettled,
} satisfies Record<RetryOutcome, typeof m.administrationWithdrawalRetrySettled>;

/** What a withdrawal retry action's run says, and the callbacks that say it. */
export const useWithdrawalRetryMessage = (locale: Locale) => {
  const router = useRouter();
  const [message, setMessage] = useState<string | null>(null);
  return {
    message,
    clearMessage: () => setMessage(null),
    callbacks: {
      onSuccess: ({
        data,
      }: {
        readonly data?: { readonly outcome: RetryOutcome };
      }) => {
        if (!data) return;
        setMessage(outcomeMessage[data.outcome]({}, { locale }));
        router.refresh();
      },
      onError: ({
        error,
      }: {
        readonly error: { readonly serverError?: string };
      }) =>
        setMessage(
          error.serverError ??
            m.administrationWithdrawalRetryUnavailable({}, { locale })
        ),
      onTransportError: () =>
        setMessage(m.administrationWithdrawalRetryInterrupted({}, { locale })),
    },
  };
};

/**
 * What stops a withdrawal, with a way to run its settlement now, and how the
 * run went. Without `children` nothing stops it, and only the message shows.
 */
export function WithdrawalRetryNotice({
  children,
  isRetrying,
  locale,
  message,
  onRetry,
}: {
  readonly children: ReactNode;
  readonly isRetrying: boolean;
  readonly locale: Locale;
  readonly message: string | null;
  readonly onRetry: () => void;
}) {
  return (
    <>
      {children && (
        <AdministrationAlert className="mt-4" status="error">
          {children}
          <Button
            aria-busy={isRetrying || undefined}
            className="mt-3"
            disabled={isRetrying}
            onClick={onRetry}
            size="sm"
            type="button"
            variant="secondary"
            wrap
          >
            {isRetrying
              ? m.administrationWithdrawalRetrying({}, { locale })
              : m.administrationWithdrawalRetry({}, { locale })}
          </Button>
        </AdministrationAlert>
      )}
      <p
        className={message ? "mt-3 text-sm font-semibold" : "sr-only"}
        role="status"
      >
        {message}
      </p>
    </>
  );
}
