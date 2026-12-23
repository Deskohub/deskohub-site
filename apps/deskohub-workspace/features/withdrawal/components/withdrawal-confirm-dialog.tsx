"use client";

import Interpolate from "@doist/react-interpolate";
import { CheckCircle2 } from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { type Locale, m } from "@/features/i18n";
import { formatReservationDisplayDateTime } from "@/features/reservation/reservation-date";
import type { WithdrawableContractKind } from "@/features/withdrawal/withdrawal-identifiers";
import type {
  WithdrawalQuoteData,
  WithdrawalReceiptData,
  WithdrawalRefusal,
} from "@/features/withdrawal/withdrawal-read-model";
import { Button } from "@/shared/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/shared/components/ui/dialog";
import { Input } from "@/shared/components/ui/input";
import { Label } from "@/shared/components/ui/label";
import { Skeleton } from "@/shared/components/ui/skeleton";
import { textLink } from "@/shared/components/ui/text-link";
import { formatMoney } from "@/shared/money/money";
import type { UnconfirmedChange } from "@/shared/utils/settle-unclear-action";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";

/** What the withdrawal dialog shows, step by step. */
export type WithdrawalDialogView =
  /** The quote is being read. */
  | { readonly step: "loading" }
  /**
   * The customer can't withdraw (any more), for `reason`; `notReceived` after
   * a submission that wasn't recorded.
   */
  | {
      readonly step: "refused";
      readonly reason: WithdrawalRefusal;
      readonly notReceived: boolean;
    }
  /** The quote couldn't be read; `message` is the server's, if any. */
  | {
      readonly step: "failed";
      readonly message: string | undefined;
      readonly retryable: boolean;
    }
  /** The statement to confirm. */
  | {
      readonly step: "statement";
      readonly quote: WithdrawalQuoteData;
      readonly refundChanged: boolean;
      readonly pending: boolean;
      /** The last submission isn't recorded, or that couldn't be checked. */
      readonly unsettled: UnsettledWithdrawal | undefined;
      /** The server asked for a typed name the profile couldn't supply. */
      readonly nameRequired: boolean;
    }
  /** The withdrawal was received. */
  | {
      readonly step: "received";
      readonly quote: WithdrawalQuoteData;
      readonly receipt: WithdrawalReceiptData;
    }
  /** The withdrawal is recorded, but its receipt couldn't be read. */
  | { readonly step: "recorded"; readonly receiptEmail: string };

type UnsettledWithdrawal =
  | { readonly status: "not_received" }
  | UnconfirmedChange;

/** Withdrawal copy whose `emailLink` tag writes to the provider. */
function WithdrawalContactCopy({ copy }: { readonly copy: string }) {
  return (
    <Interpolate
      string={copy}
      mapping={{
        emailLink: (label) => (
          <a
            className={textLink({ tone: "inherit" })}
            href={`mailto:${workspaceSiteConstants.contact.infoEmail}`}
          >
            {label}
          </a>
        ),
      }}
    />
  );
}

function ContractRow({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="grid gap-1 rounded-2xl border border-navy-blue/8 bg-white/80 px-4 py-3 sm:grid-cols-[10rem_1fr] sm:gap-4">
      <dt className="text-xs font-semibold uppercase tracking-[0.14em] text-navy-blue/52">
        {label}
      </dt>
      <dd className="m-0 min-w-0 break-words text-base font-semibold text-navy-blue">
        {children}
      </dd>
    </div>
  );
}

function WithdrawalContractRows({
  contractLabel,
  isPass,
  locale,
  reference,
}: {
  readonly contractLabel: string;
  readonly isPass: boolean;
  readonly locale: Locale;
  readonly reference: string;
}) {
  return (
    <>
      <ContractRow
        label={(isPass
          ? m.invoiceReservationReferenceLabel
          : m.withdrawalReservationReference)({}, { locale })}
      >
        <span className="font-mono text-sm">{reference}</span>
      </ContractRow>
      <ContractRow
        label={(isPass ? m.passGiftMailPass : m.withdrawalReservationLabel)(
          {},
          { locale }
        )}
      >
        {contractLabel}
      </ContractRow>
    </>
  );
}

/**
 * The withdrawal dialog (§1830a(3)–(5)): the statement with the contract,
 * the customer's name and receipt email, what they get back and a separate
 * "Confirm withdrawal" button, then its receipt. No reason, address or
 * signature.
 */
export function WithdrawalConfirmDialog({
  contractKind,
  locale,
  onConfirm,
  onOpenChange,
  onRetry,
  open,
  reference,
  view,
}: {
  readonly contractKind: WithdrawableContractKind;
  readonly locale: Locale;
  /** Submits the statement; `customerName` is the typed name, when asked. */
  readonly onConfirm: (customerName: string | undefined) => void;
  readonly onOpenChange: (open: boolean) => void;
  /** Reads the quote again after it failed. */
  readonly onRetry: () => void;
  readonly open: boolean;
  /** The contract reference as the surface shows it. */
  readonly reference: string;
  readonly view: WithdrawalDialogView;
}) {
  const pending = view.step === "statement" && view.pending;
  const close = () => onOpenChange(false);

  return (
    <Dialog
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
      open={open}
    >
      <DialogContent
        aria-describedby={
          view.step === "statement"
            ? undefined
            : "withdrawal-dialog-description"
        }
        className="flex max-h-[calc(100dvh-2rem)] max-w-2xl flex-col"
        locale={locale}
        // Open on the close button: focusing the name input would select a
        // typed name, one keystroke from erasing it.
        onOpenAutoFocus={(event) => {
          const closeButton =
            event.currentTarget instanceof HTMLElement
              ? event.currentTarget.querySelector<HTMLElement>(
                  ":scope > button"
                )
              : null;
          if (!closeButton) return;
          event.preventDefault();
          closeButton.focus();
        }}
      >
        {/* The body scrolls inside the dialog; the inset keeps focus rings visible. */}
        <div className="-m-1 min-h-0 overflow-y-auto p-1">
          <WithdrawalDialogBody
            isPass={contractKind !== "reservation"}
            locale={locale}
            onClose={close}
            onConfirm={onConfirm}
            onRetry={onRetry}
            reference={reference}
            view={view}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}

function WithdrawalDialogBody({
  isPass,
  locale,
  onClose,
  onConfirm,
  onRetry,
  reference,
  view,
}: {
  readonly isPass: boolean;
  readonly locale: Locale;
  readonly onClose: () => void;
  readonly onConfirm: (customerName: string | undefined) => void;
  readonly onRetry: () => void;
  readonly reference: string;
  readonly view: WithdrawalDialogView;
}) {
  switch (view.step) {
    case "loading":
      return <WithdrawalLoading locale={locale} />;
    case "refused":
      return (
        <WithdrawalNotice
          locale={locale}
          message={
            <>
              {(isPass ? passRefusalMessages : refusalMessages)[view.reason](
                {},
                { locale }
              )}
              {view.reason !== "already_withdrawn" && (
                <>
                  {" "}
                  <WithdrawalContactCopy
                    copy={(view.notReceived
                      ? m.withdrawalNotReceivedRefused
                      : m.withdrawalRefusedEmail)({}, { locale })}
                  />
                </>
              )}
            </>
          }
          onClose={onClose}
          title={(isPass
            ? m.withdrawalConfirmTitle
            : m.withdrawalUnavailableTitle)({}, { locale })}
        />
      );
    case "failed":
      return (
        <WithdrawalNotice
          locale={locale}
          message={
            <>
              {view.message ?? m.withdrawalLoadFailed({}, { locale })}{" "}
              <WithdrawalContactCopy
                copy={m.withdrawalLoadFailedEmail({}, { locale })}
              />
            </>
          }
          onClose={onClose}
          onRetry={view.retryable ? onRetry : undefined}
          title={m.withdrawalConfirmTitle({}, { locale })}
        />
      );
    case "statement":
      return (
        <WithdrawalStatementForm
          isPass={isPass}
          locale={locale}
          nameRequired={view.nameRequired}
          onConfirm={onConfirm}
          onDecline={onClose}
          pending={view.pending}
          quote={view.quote}
          reference={reference}
          refundChanged={view.refundChanged}
          unsettled={view.unsettled}
        />
      );
    case "recorded":
      return (
        <WithdrawalNotice
          locale={locale}
          message={m.withdrawalRecorded(
            { email: view.receiptEmail },
            { locale }
          )}
          onClose={onClose}
          title={m.withdrawalReceivedTitle({}, { locale })}
        />
      );
    case "received":
      return (
        <WithdrawalReceived
          isPass={isPass}
          locale={locale}
          onClose={onClose}
          quote={view.quote}
          receipt={view.receipt}
          reference={reference}
        />
      );
  }
}

const refusalMessages = {
  not_withdrawable: m.withdrawalRefusedNotWithdrawable,
  business_purpose: m.withdrawalRefusedBusinessPurpose,
  period_ended: m.withdrawalRefusedPeriodEnded,
  performance_started: m.withdrawalRefusedPerformanceStarted,
  already_withdrawn: m.withdrawalRefusedAlreadyWithdrawn,
  not_found: m.withdrawalRefusedNotFound,
} satisfies Record<WithdrawalRefusal, typeof m.withdrawalRefusedNotFound>;

const passRefusalMessages = {
  not_withdrawable: m.withdrawalPassRefusedNotWithdrawable,
  business_purpose: m.withdrawalPassRefusedBusinessPurpose,
  period_ended: m.withdrawalRefusedPeriodEnded,
  performance_started: m.withdrawalPassRefusedPerformanceStarted,
  already_withdrawn: m.withdrawalReceivedTitle,
  not_found: m.withdrawalPassRefusedNotFound,
} satisfies Record<WithdrawalRefusal, typeof m.withdrawalRefusedNotFound>;

/** The quote is on its way: the statement's shape, announced once. */
function WithdrawalLoading({ locale }: { readonly locale: Locale }) {
  return (
    <div className="grid gap-6">
      <DialogHeader>
        <DialogTitle>{m.withdrawalConfirmTitle({}, { locale })}</DialogTitle>
        <DialogDescription
          className="sr-only"
          id="withdrawal-dialog-description"
        >
          {m.withdrawalLoading({}, { locale })}
        </DialogDescription>
      </DialogHeader>
      <div aria-hidden="true" className="grid gap-3">
        <WithdrawalSkeletonBlock height="row" />
        <WithdrawalSkeletonBlock height="row" />
        <WithdrawalSkeletonBlock height="row" />
        <WithdrawalSkeletonBlock height="summary" />
      </div>
    </div>
  );
}

/** A rounded placeholder block; the frame rounds the skeleton's corners. */
function WithdrawalSkeletonBlock({
  height,
}: {
  readonly height: "row" | "summary";
}) {
  return (
    <div className="overflow-hidden rounded-2xl">
      <Skeleton className={height === "row" ? "h-14" : "h-28"} />
    </div>
  );
}

/**
 * Why the statement can't be shown, with a retry where one can help. Unless
 * the withdrawal is received, `message` says where to email one instead: the
 * right to withdraw doesn't depend on this dialog.
 */
function WithdrawalNotice({
  locale,
  message,
  onClose,
  onRetry,
  title,
}: {
  readonly locale: Locale;
  readonly message: ReactNode;
  readonly onClose: () => void;
  readonly onRetry?: (() => void) | undefined;
  readonly title: string;
}) {
  return (
    <div className="grid gap-6">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription id="withdrawal-dialog-description">
          <span className="text-base leading-7 text-navy-blue/72">
            {message}
          </span>
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3 sm:flex-row sm:justify-end">
        {onRetry && (
          <Button onClick={onRetry} size="lg" type="button">
            {m.withdrawalRetry({}, { locale })}
          </Button>
        )}
        <Button
          onClick={onClose}
          size="lg"
          type="button"
          variant={onRetry ? "secondary" : "primary"}
        >
          {m.withdrawalClose({}, { locale })}
        </Button>
      </div>
    </div>
  );
}

function WithdrawalStatementForm({
  isPass,
  locale,
  nameRequired,
  onConfirm,
  onDecline,
  pending,
  quote,
  reference,
  refundChanged,
  unsettled,
}: {
  readonly isPass: boolean;
  readonly locale: Locale;
  readonly nameRequired: boolean;
  readonly onConfirm: (customerName: string | undefined) => void;
  readonly onDecline: () => void;
  readonly pending: boolean;
  readonly quote: WithdrawalQuoteData;
  readonly reference: string;
  readonly refundChanged: boolean;
  readonly unsettled: UnsettledWithdrawal | undefined;
}) {
  // The name comes from the account; an input stands in only when the
  // account has none to show (its contact details couldn't be read).
  const knownName = nameRequired ? null : quote.customerName;
  const [name, setName] = useState("");
  const [submitted, setSubmitted] = useState(nameRequired);

  const nameError = knownName === null && submitted && name.trim() === "";
  const basis = quote.refundBasis;
  const deduction = {
    ...quote.paidAmount,
    value: quote.paidAmount.value - quote.refundAmount.value,
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitted(true);
    if (knownName !== null) {
      onConfirm(undefined);
      return;
    }
    const typedName = name.trim();
    if (typedName !== "") onConfirm(typedName);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{m.withdrawalConfirmTitle({}, { locale })}</DialogTitle>
      </DialogHeader>

      <form className="mt-6 grid gap-6" noValidate onSubmit={submit}>
        <div className="grid gap-3">
          <dl className="m-0 grid gap-3">
            <WithdrawalContractRows
              contractLabel={quote.contractLabel}
              isPass={isPass}
              locale={locale}
              reference={reference}
            />
            {knownName !== null && (
              <ContractRow label={m.withdrawalCustomerName({}, { locale })}>
                {knownName}
              </ContractRow>
            )}
          </dl>

          {knownName === null && (
            <div className="grid gap-2">
              <Label htmlFor="withdrawal-name">
                {m.withdrawalConfirmNameLabel({}, { locale })}
              </Label>
              <Input
                aria-describedby={
                  nameError ? "withdrawal-name-error" : undefined
                }
                aria-invalid={nameError || undefined}
                autoComplete="name"
                variant={nameError ? "error" : "default"}
                disabled={pending}
                id="withdrawal-name"
                onChange={(event) => setName(event.target.value)}
                value={name}
              />
              {nameError && (
                <p
                  className="text-sm font-medium text-admin-danger"
                  id="withdrawal-name-error"
                >
                  {m.withdrawalConfirmNameRequired({}, { locale })}
                </p>
              )}
            </div>
          )}

          <dl className="m-0 grid gap-3">
            <ContractRow
              label={m.withdrawalConfirmReceiptLabel({}, { locale })}
            >
              {quote.receiptEmail}
            </ContractRow>
          </dl>
        </div>

        <div className="rounded-2xl border border-navy-blue/8 bg-white/80 px-4 py-3 text-navy-blue">
          <dl className="m-0 grid gap-2 text-sm tabular-nums">
            <div className="flex items-baseline justify-between gap-4">
              <dt>{m.withdrawalPaidAmount({}, { locale })}</dt>
              <dd className="m-0 shrink-0 text-right">
                {formatMoney(quote.paidAmount, locale)}
              </dd>
            </div>
            {basis.kind === "partial" && (
              <div className="flex items-baseline justify-between gap-4 text-navy-blue/60">
                <dt>
                  {basis.unit === "entry"
                    ? m.withdrawalStartedEntries(
                        { count: basis.total - basis.unstarted },
                        { locale }
                      )
                    : {
                        hour: m.withdrawalStartedHours,
                        day: m.withdrawalStartedDays,
                      }[basis.unit](
                        {
                          started: basis.total - basis.unstarted,
                          total: basis.total,
                        },
                        { locale }
                      )}
                </dt>
                <dd className="m-0 shrink-0 text-right">
                  −{formatMoney(deduction, locale)}
                </dd>
              </div>
            )}
            <div className="mt-1 flex items-baseline justify-between gap-4 border-t border-navy-blue/10 pt-3 text-base font-semibold">
              <dt>
                {(isPass
                  ? m.passWithdrawalRefundTotal
                  : m.withdrawalRefundAmount)({}, { locale })}
              </dt>
              <dd className="m-0 shrink-0 text-right">
                {formatMoney(quote.refundAmount, locale)}
              </dd>
            </div>
          </dl>
          <p className="mt-1 text-xs leading-5 text-navy-blue/60">
            {(isPass
              ? m.passWithdrawalRefundNote
              : m.withdrawalConfirmRefundNote)({}, { locale })}
          </p>
        </div>

        <p className="empty:hidden text-sm font-medium" role="status">
          {refundChanged && m.withdrawalRefundChanged({}, { locale })}
        </p>

        <p
          className="empty:hidden text-sm font-medium text-admin-danger"
          role="alert"
        >
          {!pending && unsettled?.status === "not_received" && (
            <WithdrawalContactCopy
              copy={m.withdrawalNotReceived({}, { locale })}
            />
          )}
          {!pending && unsettled?.status === "unconfirmed" && (
            <>
              {unsettled.reason && `${unsettled.reason} `}
              {/* A reason brings its own next step, so the copy after it adds
                  only what to do when that doesn't help. */}
              <WithdrawalContactCopy
                copy={(unsettled.reason
                  ? m.withdrawalUnconfirmedAfterReason
                  : m.withdrawalUnconfirmed)(
                  { email: quote.receiptEmail },
                  { locale }
                )}
              />
            </>
          )}
        </p>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <Button
            id="withdrawal-confirm-submit"
            pending={pending}
            size="lg"
            tone="danger"
            type="submit"
            wrap
          >
            {m.withdrawalConfirmSubmit({}, { locale })}
          </Button>
          <Button
            disabled={pending}
            onClick={onDecline}
            size="lg"
            tone="positive"
            type="button"
          >
            {m.withdrawalConfirmDecline({}, { locale })}
          </Button>
        </div>
      </form>
    </>
  );
}

/** The receipt of a submitted withdrawal (§1830a(5)): what, when, and the refund. */
function WithdrawalReceived({
  isPass,
  locale,
  onClose,
  quote,
  receipt,
  reference,
}: {
  readonly isPass: boolean;
  readonly locale: Locale;
  readonly onClose: () => void;
  readonly quote: WithdrawalQuoteData;
  readonly receipt: WithdrawalReceiptData;
  readonly reference: string;
}) {
  return (
    <div className="grid gap-6">
      <DialogHeader className="items-start gap-5">
        <div className="flex size-16 shrink-0 items-center justify-center rounded-full bg-aquamarine-green/14 text-aquamarine-ink ring-8 ring-aquamarine-green/8">
          <CheckCircle2 aria-hidden="true" className="size-9" />
        </div>
        <DialogTitle>{m.withdrawalReceivedTitle({}, { locale })}</DialogTitle>
        <DialogDescription
          className="sr-only"
          id="withdrawal-dialog-description"
        >
          {m.withdrawalReceivedEmailed(
            { email: receipt.receiptEmail },
            { locale }
          )}
        </DialogDescription>
      </DialogHeader>
      <dl className="m-0 grid gap-3">
        <WithdrawalContractRows
          contractLabel={quote.contractLabel}
          isPass={isPass}
          locale={locale}
          reference={reference}
        />
        <ContractRow label={m.withdrawalSubmittedAt({}, { locale })}>
          {formatReservationDisplayDateTime(
            Temporal.Instant.from(receipt.submittedAt),
            locale
          )}
        </ContractRow>
        <ContractRow
          label={(isPass
            ? m.passWithdrawalRefundTotal
            : m.withdrawalRefundAmount)({}, { locale })}
        >
          <span className="tabular-nums">
            {formatMoney(receipt.refundAmount, locale)}
          </span>
        </ContractRow>
      </dl>
      {isPass && receipt.refundAmount.value > 0 && (
        <p className="text-sm leading-6 text-navy-blue/70">
          {m.passWithdrawalRefundNote({}, { locale })}
        </p>
      )}
      <p className="text-sm leading-6 text-navy-blue/70">
        {m.withdrawalReceivedEmailed(
          { email: receipt.receiptEmail },
          { locale }
        )}
      </p>
      <div className="flex justify-end">
        <Button
          className="sm:w-auto"
          fullWidth
          onClick={onClose}
          size="lg"
          type="button"
        >
          {m.withdrawalClose({}, { locale })}
        </Button>
      </div>
    </div>
  );
}
