"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  quoteContractWithdrawal,
  type WithdrawalQuoteResult,
  type WithdrawalResult,
  withdrawFromContract,
} from "@/features/account/withdrawal-actions";
import { type Locale, m } from "@/features/i18n";
import { canRetryQuote } from "@/features/withdrawal/withdrawal-account-error";
import type {
  WithdrawalQuoteData,
  WithdrawalRefusal,
} from "@/features/withdrawal/withdrawal-read-model";
import { UnstyledButton } from "@/shared/components/ui/unstyled-button";
import { cn } from "@/shared/utils";
import {
  settleUnclearAction,
  type UnconfirmedChange,
} from "@/shared/utils/settle-unclear-action";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import {
  WithdrawalConfirmDialog,
  type WithdrawalDialogView,
} from "./withdrawal-confirm-dialog";

type StatementQuote = {
  readonly quote: WithdrawalQuoteData;
  readonly refundChanged: boolean;
  /** The server asked for a typed name, which later submissions keep sending. */
  readonly nameRequired: boolean;
};

/** How an unclear submission turned out, once the contract was read again. */
type SettledWithdrawal =
  /** The withdrawal is recorded; its receipt was lost with the answer. */
  | { readonly status: "recorded" }
  /** No withdrawal was recorded when it was checked; one may still arrive. */
  | { readonly status: "not_found_yet" }
  /** No withdrawal is recorded, and one can't be submitted online any more. */
  | {
      readonly status: "not_received_refused";
      readonly reason: WithdrawalRefusal;
    }
  | UnconfirmedChange;

/**
 * Settles a submission by quoting the contract again, which only reads: a
 * recorded withdrawal refuses the quote as already withdrawn.
 */
const settleWithdrawal = async ({
  contract,
}: Pick<
  Parameters<typeof withdrawFromContract>[0],
  "contract"
>): Promise<SettledWithdrawal> => {
  const { data, serverError } = await quoteContractWithdrawal({ contract });
  if (!data) return { status: "unconfirmed", reason: serverError };
  if (data.status === "available") return { status: "not_found_yet" };
  return data.reason === "already_withdrawn"
    ? { status: "recorded" }
    : { status: "not_received_refused", reason: data.reason };
};

/** Opens the live quote, the statement to confirm, and its receipt. */
export function WithdrawalLink({
  className,
  contract,
  locale,
  reference,
}: {
  readonly className?: string;
  readonly contract: Parameters<typeof quoteContractWithdrawal>[0]["contract"];
  readonly locale: Locale;
  readonly reference: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [statementQuote, setStatementQuote] = useState<StatementQuote>();
  const quote = useWorkspaceAction(quoteContractWithdrawal, {});
  const withdrawal = useWorkspaceAction(
    settleUnclearAction(withdrawFromContract, settleWithdrawal),
    {
      onSuccess: ({ data }) => {
        if (data.status === "refund_changed") {
          setStatementQuote((confirmed) => ({
            quote: data.quote,
            refundChanged: true,
            nameRequired: confirmed?.nameRequired ?? false,
          }));
        }
      },
    }
  );

  const loadQuote = () => quote.execute({ contract });

  const openDialog = () => {
    withdrawal.reset();
    setStatementQuote(undefined);
    setOpen(true);
    loadQuote();
  };

  const changeOpen = (next: boolean) => {
    if (next || withdrawal.isExecuting) return;
    setOpen(false);
    const status = withdrawal.result.data?.status;
    if (status === "withdrawn" || status === "recorded") router.refresh();
  };

  const view = dialogView({
    quoted: quote.result.data,
    statementQuote:
      statementQuote?.quote.contractId === contract.orderId
        ? statementQuote
        : undefined,
    quoteServerError: quote.result.serverError,
    quoteRetryable: canRetryQuote(quote.result),
    quoteSettled: !quote.isIdle && !quote.isExecuting,
    submitted: withdrawal.result.data,
    submitting: withdrawal.isExecuting,
  });

  const confirm = (customerName: string | undefined) => {
    if (view.step !== "statement" || view.pending) return;
    setStatementQuote({
      quote: view.quote,
      refundChanged: view.refundChanged,
      nameRequired: view.nameRequired,
    });
    withdrawal.execute({
      contract,
      refundTermsKey: view.quote.refundTermsKey,
      ...(customerName !== undefined && { customerName }),
    });
  };

  return (
    <>
      <UnstyledButton
        className={cn("group shrink-0 self-center", className)}
        data-pass-withdrawal-link={
          contract.kind === "reservation" ? undefined : ""
        }
        data-reservation-withdrawal-link={
          contract.kind === "reservation" ? "" : undefined
        }
        onClick={openDialog}
      >
        <span className="block py-1 text-right text-admin-2xs leading-4 text-danger-action underline-offset-4 group-hover:text-danger-action-strong group-hover:underline">
          {m.reservationWithdrawalAction({}, { locale })}
        </span>
      </UnstyledButton>
      <WithdrawalConfirmDialog
        contractKind={contract.kind}
        locale={locale}
        onConfirm={confirm}
        onOpenChange={changeOpen}
        onRetry={loadQuote}
        open={open}
        reference={reference}
        view={view}
      />
    </>
  );
}

/** What the dialog shows for the quote and the submission so far. */
function dialogView({
  quoted,
  statementQuote,
  quoteServerError,
  quoteRetryable,
  quoteSettled,
  submitted,
  submitting,
}: {
  readonly quoted: WithdrawalQuoteResult | undefined;
  readonly statementQuote: StatementQuote | undefined;
  readonly quoteServerError: string | undefined;
  readonly quoteRetryable: boolean;
  readonly quoteSettled: boolean;
  readonly submitted: WithdrawalResult | SettledWithdrawal | undefined;
  readonly submitting: boolean;
}): WithdrawalDialogView {
  if (
    submitted?.status === "refused" ||
    submitted?.status === "not_received_refused"
  ) {
    return {
      step: "refused",
      reason: submitted.reason,
      notReceived: submitted.reason !== "already_withdrawn",
    };
  }
  const current =
    submitted?.status === "refund_changed"
      ? {
          quote: submitted.quote,
          refundChanged: true,
          nameRequired: statementQuote?.nameRequired ?? false,
        }
      : (statementQuote ??
        (quoteSettled && quoted?.status === "available"
          ? { quote: quoted.quote, refundChanged: false, nameRequired: false }
          : undefined));
  if (!current) {
    if (!quoteSettled) return { step: "loading" };
    if (quoted?.status === "refused") {
      return { step: "refused", reason: quoted.reason, notReceived: false };
    }
    return {
      step: "failed",
      message: quoteServerError,
      retryable: quoteRetryable,
    };
  }
  if (submitted?.status === "withdrawn") {
    return {
      step: "received",
      quote: current.quote,
      receipt: submitted.receipt,
    };
  }
  if (submitted?.status === "recorded") {
    return { step: "recorded", receiptEmail: current.quote.receiptEmail };
  }
  // The check found nothing, but the submission may still be on its way.
  const unsettled =
    submitted?.status === "not_found_yet"
      ? ({ status: "unconfirmed" } as const)
      : submitted;
  return {
    step: "statement",
    ...current,
    pending: submitting,
    unsettled: unsettled?.status === "unconfirmed" ? unsettled : undefined,
    nameRequired: current.nameRequired || submitted?.status === "name_required",
  };
}
