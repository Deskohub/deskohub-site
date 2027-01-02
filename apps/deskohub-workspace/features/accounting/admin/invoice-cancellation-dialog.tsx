"use client";

import { formatCurrencyAmount } from "@deskohub/i18n/currency";
import type { AdministrationInvoiceIdType } from "@deskohub/workspace-admin-api";
import { findMoneyEntryProblem } from "@deskohub/workspace-domain/features/administration/money-entry-message";
import { findWorkspaceCurrencyDefinition } from "@deskohub/workspace-domain/shared/money/currencies";
import { readMoneyEntry } from "@deskohub/workspace-domain/shared/money/money-entry";
import { BigDecimal, Result } from "effect";
import { FileX } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";
import { AdministrationAlert } from "@/features/administration/components";
import { m } from "@/features/administration/i18n";
import { AdministrationPanelLoading } from "@/features/administration/loading";
import { MoneyInput } from "@/features/administration/money-input";
import {
  ReservationCancellationConsequences,
  ReservationCancellationEffects,
  type ReservationCancellationFormValues,
  useReservationCancellationForm,
} from "@/features/administration/reservation-cancellation-consequences";
import { ReservationChangeFacts } from "@/features/administration/reservation-change-facts";
import type { Locale } from "@/features/i18n";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import { DateInput } from "@/shared/components/date-time/date-input";
import { Button } from "@/shared/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/shared/components/ui/dialog";
import { Form } from "@/shared/components/ui/form";
import { Label } from "@/shared/components/ui/label";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { toPlainDecimalString } from "@/shared/money/money";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import {
  cancelAdministrationInvoice,
  creditAdministrationInvoice,
  previewAdministrationInvoiceCancellation,
} from "./actions";
import type { InvoiceCancellationPreview } from "./invoice-cancellation-preview";

type LiveInvoiceCancellationPreview = Extract<
  InvoiceCancellationPreview,
  { readonly state: "live" }
>;

type CorrectionMode = "full" | "partial";

/**
 * "Cancel invoice" (and partial credit note) with its confirmation. Opening it
 * reads what correcting the invoice would do; the dialog warns about each
 * consequence and submits exactly the warnings it showed, so the server
 * refuses when they have changed since.
 */
export function InvoiceCancellation({
  invoiceId,
  invoiceNumber,
  onCancelled,
  placement,
}: {
  readonly invoiceId: AdministrationInvoiceIdType;
  readonly invoiceNumber: string;
  /** Reports the outcome for the caller to show after the dialog closes. */
  readonly onCancelled: (message: string) => void;
  /** A list row's icon button, or the detail page's labelled button. */
  readonly placement: "row" | "detail";
}) {
  const router = useRouter();
  const locale = useRouteLocale();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<InvoiceCancellationPreview | null>(
    null
  );
  // The first read after opening picks the starting mode. After that only the
  // operator changes it: a switch to a full cancellation can't be undone.
  const [chosenMode, setChosenMode] = useState<CorrectionMode | null>(null);
  const mode = chosenMode ?? "full";
  const [error, setError] = useState<string | null>(null);
  const previewAction = useWorkspaceAction(
    previewAdministrationInvoiceCancellation,
    {
      onSuccess: ({ data }) => {
        if (!data) return;
        setPreview(data);
        if (data.state === "live") {
          const startingMode =
            data.partialCreditAllowed === true && data.suggestedCreditAmount
              ? "partial"
              : "full";
          setChosenMode((current) => current ?? startingMode);
        } else {
          router.refresh();
        }
      },
      onError: ({ error: actionError }) =>
        setError(
          actionError.serverError ??
            m.accountingInvoiceCancelPreviewFailed({}, { locale })
        ),
      onTransportError: () =>
        setError(m.accountingInvoiceCancelPreviewFailed({}, { locale })),
    }
  );
  const cancelAction = useWorkspaceAction(cancelAdministrationInvoice, {
    onSuccess: ({ data }) => {
      if (!data) return;
      setOpen(false);
      const { correctiveDocumentNumber } = data;
      onCancelled(
        data.reservationEmail
          ? {
              failed: m.accountingInvoiceCancelSucceededReservationEmailFailed,
              not_requested:
                m.accountingInvoiceCancelSucceededReservationEmailNotRequested,
              sent: m.accountingInvoiceCancelSucceededReservationEmailSent,
            }[data.reservationEmail]({ correctiveDocumentNumber }, { locale })
          : m.accountingInvoiceCancelSucceeded(
              { correctiveDocumentNumber },
              { locale }
            )
      );
      router.refresh();
    },
    onError: ({ error: actionError }) => {
      setError(
        actionError.serverError ??
          m.accountingInvoiceCancelFailed({}, { locale })
      );
      // A refusal such as a changed confirmation means the warnings are out
      // of date: read them again so the operator confirms the current ones.
      previewAction.execute({ invoiceId });
      router.refresh();
    },
    onTransportError: () =>
      setError(m.accountingInvoiceCancelInterrupted({}, { locale })),
  });
  const creditAction = useWorkspaceAction(creditAdministrationInvoice, {
    onSuccess: ({ data }) => {
      if (!data) return;
      setOpen(false);
      onCancelled(
        m.accountingInvoiceCreditSucceeded(
          { correctiveDocumentNumber: data.correctiveDocumentNumber },
          { locale }
        )
      );
      router.refresh();
    },
    onError: ({ error: actionError }) => {
      setError(
        actionError.serverError ??
          m.accountingInvoiceCreditFailed({}, { locale })
      );
      previewAction.execute({ invoiceId });
      router.refresh();
    },
    onTransportError: () =>
      setError(m.accountingInvoiceCancelInterrupted({}, { locale })),
  });

  const isExecuting = cancelAction.isExecuting || creditAction.isExecuting;

  return (
    <Dialog
      onOpenChange={(nextOpen) => {
        setError(null);
        setOpen(nextOpen);
        if (nextOpen) {
          setPreview(null);
          setChosenMode(null);
          previewAction.execute({ invoiceId });
        }
      }}
      open={open}
    >
      <DialogTrigger asChild>
        {placement === "row" ? (
          <Button
            aria-label={m.accountingInvoiceCancelLabel(
              { invoiceNumber },
              { locale }
            )}
            size="icon"
            type="button"
            variant="ghost"
          >
            <FileX aria-hidden className="size-4" />
          </Button>
        ) : (
          <Button type="button" variant="secondary">
            <FileX aria-hidden className="size-4" />{" "}
            {m.accountingInvoiceCancelOpen({}, { locale })}
          </Button>
        )}
      </DialogTrigger>
      <DialogContent locale={locale}>
        <DialogHeader>
          <DialogTitle>
            {mode === "partial"
              ? m.accountingInvoicePartialCreditTitle(
                  { invoiceNumber },
                  { locale }
                )
              : m.accountingInvoiceCancelTitle({ invoiceNumber }, { locale })}
          </DialogTitle>
          <DialogDescription>
            {mode === "partial"
              ? m.accountingInvoicePartialCreditDescription(
                  { invoiceNumber },
                  { locale }
                )
              : m.accountingInvoiceCancelDescription(
                  { invoiceNumber },
                  { locale }
                )}
          </DialogDescription>
        </DialogHeader>
        {/* One region for the dialog's life: a re-read plan changes the
            form around it, never the region that announces a refusal. */}
        <div role="alert">
          {error && (
            <AdministrationAlert status="error">{error}</AdministrationAlert>
          )}
        </div>
        {preview?.state === "live" ? (
          <InvoiceCancellationForm
            isExecuting={isExecuting}
            locale={locale}
            mode={mode}
            onError={setError}
            onModeChange={setChosenMode}
            onSubmitCancel={({ eventDate, sendCancellationEmail }) => {
              setError(null);
              cancelAction.execute({
                invoiceId,
                confirmedCustomerNotice: preview.customerNotice === "owed",
                ...(eventDate !== undefined && { eventDate }),
                ...(preview.reservation && {
                  reservation: {
                    sendCancellationEmail,
                    // The server refuses a booking that changed since.
                    ...(preview.reservation.subject.factsVersion && {
                      confirmedFactsVersion:
                        preview.reservation.subject.factsVersion,
                    }),
                  },
                }),
              });
            }}
            onSubmitCredit={(input) => {
              setError(null);
              creditAction.execute({
                invoiceId,
                amount: input.creditedAmount,
                confirmedCustomerNotice: preview.customerNotice === "owed",
                ...(input.eventDate !== undefined && {
                  eventDate: input.eventDate,
                }),
                requestId: input.requestId,
              });
            }}
            preview={preview}
          />
        ) : (
          <InvoiceCancellationPending
            loading={!preview && !error}
            locale={locale}
            preview={preview}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The dialog while it reads the plan, when reading failed, or when the invoice was cancelled meanwhile. */
function InvoiceCancellationPending({
  loading,
  locale,
  preview,
}: {
  readonly loading: boolean;
  readonly locale: Locale;
  readonly preview: InvoiceCancellationPreview | null;
}) {
  return (
    <>
      {loading && (
        <AdministrationPanelLoading
          label={m.accountingInvoiceCancelLoading({}, { locale })}
        />
      )}
      {preview?.state === "cancelled" && (
        <AdministrationAlert status="warning">
          {m.accountingInvoiceCancelAlreadyCancelled({}, { locale })}
        </AdministrationAlert>
      )}
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="secondary">
            {m.accountingInvoiceCancelKeep({}, { locale })}
          </Button>
        </DialogClose>
      </DialogFooter>
    </>
  );
}

/**
 * What a partial credit may be: at least one minor unit, and at least one less
 * than the balance, because crediting all of it is a full cancellation.
 */
const getPartialCreditLimits = (
  remainingAmount: string | undefined,
  exponent: number
) => {
  const smallest = BigDecimal.make(1n, exponent);
  return {
    exponent,
    minimum: smallest,
    ...(remainingAmount !== undefined && {
      maximum: BigDecimal.subtract(
        BigDecimal.fromStringUnsafe(remainingAmount),
        smallest
      ),
    }),
  };
};

/** Whether any amount fits the limits: a balance of one minor unit has none. */
const allowsPartialCredit = ({
  maximum,
  minimum,
}: ReturnType<typeof getPartialCreditLimits>) =>
  maximum === undefined || !BigDecimal.isLessThan(maximum, minimum);

/**
 * The remaining balance and the highest credit it allows. It stays beside the
 * amount and follows each new read, so it answers every refused amount.
 */
const getPartialCreditHint = ({
  currency,
  limits,
  locale,
  remainingAmount,
}: {
  readonly currency: string;
  readonly limits: ReturnType<typeof getPartialCreditLimits>;
  readonly locale: Locale;
  readonly remainingAmount: string | undefined;
}) => {
  const { exponent, maximum } = limits;
  if (remainingAmount === undefined || maximum === undefined) return undefined;
  const format = (amount: string) =>
    formatCurrencyAmount({
      amount,
      currency,
      fractionDigits: exponent,
      locale,
    });
  const remaining = format(remainingAmount);
  return allowsPartialCredit(limits)
    ? m.accountingInvoiceCreditAmountHint(
        { maximum: format(toPlainDecimalString(maximum)), remaining },
        { locale }
      )
    : m.accountingInvoiceCreditBalanceTooSmall({ remaining }, { locale });
};

const submitButtonLabel = (
  mode: CorrectionMode,
  isExecuting: boolean,
  locale: Locale
) => {
  if (mode === "partial") {
    return isExecuting
      ? m.accountingInvoiceCreditSubmitting({}, { locale })
      : m.accountingInvoiceCreditSubmit({}, { locale });
  }
  return isExecuting
    ? m.accountingInvoiceCancelSubmitting({}, { locale })
    : m.accountingInvoiceCancelSubmit({}, { locale });
};

/**
 * The confirmation for a live invoice: optionally lets staff issue a partial
 * credit note (prefilled from a recorded partial refund when present), or
 * cancel the remaining balance in full with all applicable consequences.
 */
function InvoiceCancellationForm({
  isExecuting,
  locale,
  mode,
  onError,
  onModeChange,
  onSubmitCancel,
  onSubmitCredit,
  preview,
}: {
  readonly isExecuting: boolean;
  readonly locale: Locale;
  readonly mode: CorrectionMode;
  readonly onError: (message: string | null) => void;
  readonly onModeChange: (mode: CorrectionMode) => void;
  readonly onSubmitCancel: (
    values: ReservationCancellationFormValues & {
      readonly eventDate?: string;
    }
  ) => void;
  readonly onSubmitCredit: (input: {
    readonly creditedAmount: string;
    readonly eventDate?: string;
    readonly requestId: string;
  }) => void;
  readonly preview: LiveInvoiceCancellationPreview;
}) {
  const form = useReservationCancellationForm();
  const amountInputId = useId();
  const eventDateInputId = useId();
  const eventDateHintId = useId();
  const amountErrorId = useId();
  const amountHintId = useId();
  const amountInputRef = useRef<HTMLInputElement>(null);
  // A chosen partial credit stays visible even when a newer read rules it out.
  const canChooseMode =
    preview.partialCreditAllowed === true || mode === "partial";
  // Only typed text outlives a new read of the invoice. An untouched
  // suggestion follows it, so an amount credited meanwhile isn't offered again.
  const [typedAmount, setTypedAmount] = useState<string | null>(null);
  const amount = typedAmount ?? preview.suggestedCreditAmount ?? "";
  const [amountChecked, setAmountChecked] = useState(false);
  const [eventDate, setEventDate] = useState("");
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());

  const currency = preview.currency ?? "CZK";
  const fractionDigits =
    findWorkspaceCurrencyDefinition(currency)?.exponent ?? 2;
  const amountLimits = getPartialCreditLimits(
    preview.remainingAmount,
    fractionDigits
  );
  const amountHint = getPartialCreditHint({
    currency,
    limits: amountLimits,
    locale,
    remainingAmount: preview.remainingAmount,
  });
  // With no amount left to credit, naming a lowest or highest one misleads.
  const refusal = allowsPartialCredit(amountLimits)
    ? findMoneyEntryProblem(amount, amountLimits, locale)
    : amountHint;
  const amountProblem = amountChecked ? refusal : undefined;
  const suggestedLabel = preview.suggestedCreditAmount
    ? formatCurrencyAmount({
        amount: preview.suggestedCreditAmount,
        currency,
        locale,
        fractionDigits,
      })
    : null;

  return (
    <Form {...form}>
      <form
        aria-label={m.accountingInvoiceCancelFormLabel({}, { locale })}
        className="space-y-3"
        noValidate
        onSubmit={(event) => {
          const normalizedEventDate = eventDate.trim() || undefined;
          if (mode === "partial") {
            event.preventDefault();
            onError(null);
            setAmountChecked(true);
            const entry = readMoneyEntry(amount, amountLimits);
            if (Result.isFailure(entry)) {
              amountInputRef.current?.focus();
              return;
            }
            onSubmitCredit({
              creditedAmount: toPlainDecimalString(entry.success),
              ...(normalizedEventDate !== undefined && {
                eventDate: normalizedEventDate,
              }),
              requestId,
            });
            return;
          }
          void form.handleSubmit((values) =>
            onSubmitCancel({
              ...values,
              ...(normalizedEventDate !== undefined && {
                eventDate: normalizedEventDate,
              }),
            })
          )(event);
        }}
      >
        {canChooseMode && (
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-navy-blue">
              {m.accountingInvoiceCreditModeLabel({}, { locale })}
            </legend>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-2">
              <Button
                aria-pressed={mode === "full"}
                disabled={isExecuting}
                onClick={() => {
                  onError(null);
                  onModeChange("full");
                }}
                type="button"
                variant={mode === "full" ? "primary" : "secondary"}
                wrap
              >
                {m.accountingInvoiceCreditModeFull({}, { locale })}
              </Button>
              <Button
                aria-pressed={mode === "partial"}
                disabled={isExecuting}
                onClick={() => {
                  onError(null);
                  onModeChange("partial");
                }}
                type="button"
                variant={mode === "partial" ? "primary" : "secondary"}
                wrap
              >
                {m.accountingInvoiceCreditModePartial({}, { locale })}
              </Button>
            </div>
          </fieldset>
        )}

        {mode === "partial" ? (
          <>
            <p className="text-sm text-navy-blue/75">
              {m.accountingInvoiceCreditDescription(
                { invoiceNumber: preview.invoiceNumber },
                { locale }
              )}
            </p>
            <div className="space-y-1.5">
              <Label htmlFor={amountInputId}>
                {m.accountingInvoiceCreditAmountLabel({ currency }, { locale })}
              </Label>
              <MoneyInput
                aria-describedby={`${amountErrorId} ${amountHintId}`}
                aria-invalid={amountProblem !== undefined}
                disabled={isExecuting}
                id={amountInputId}
                onChange={(event) => {
                  setTypedAmount(event.target.value);
                  setRequestId(crypto.randomUUID());
                }}
                ref={amountInputRef}
                unit={{ currency, exponent: fractionDigits }}
                value={amount}
                variant={amountProblem ? "error" : "default"}
              />
              <p
                aria-live="polite"
                className="text-sm font-medium text-burned-orange empty:sr-only"
                id={amountErrorId}
              >
                {amountProblem}
              </p>
              {amountHint && amountHint !== amountProblem && (
                <p className="text-xs text-navy-blue/65" id={amountHintId}>
                  {amountHint}
                </p>
              )}
              {suggestedLabel && (
                <p className="text-xs text-navy-blue/75">
                  {m.accountingInvoiceCreditSuggestedHint(
                    { suggested: suggestedLabel },
                    { locale }
                  )}
                </p>
              )}
            </div>
            {preview.customerNotice === "owed" && (
              <AdministrationAlert status="warning">
                {m.accountingInvoiceCreditSentWarning(
                  { invoiceNumber: preview.invoiceNumber },
                  { locale }
                )}
              </AdministrationAlert>
            )}
          </>
        ) : (
          <>
            {preview.customerNotice === "owed" && (
              <AdministrationAlert status="warning">
                {m.accountingInvoiceCancelSentWarning(
                  { invoiceNumber: preview.invoiceNumber },
                  { locale }
                )}
              </AdministrationAlert>
            )}
            {preview.passStaysActive && (
              <AdministrationAlert status="warning">
                {{
                  "entry-pack": m.accountingInvoiceCancelEntryPackWarning,
                  unlimited: m.accountingInvoiceCancelUnlimitedWarning,
                }[preview.passStaysActive]({}, { locale })}
              </AdministrationAlert>
            )}
            {preview.reservation && (
              <>
                <AdministrationAlert className="wrap-anywhere" status="warning">
                  <div className="space-y-1">
                    <p>
                      {m.accountingInvoiceCancelReservationWarning(
                        { reservation: preview.reservation.label },
                        { locale }
                      )}
                    </p>
                    <p>
                      <ReservationCancellationEffects locale={locale} />
                    </p>
                  </div>
                </AdministrationAlert>
                <ReservationChangeFacts
                  locale={locale}
                  subject={preview.reservation.subject}
                />
                {preview.reservation.subject.paymentFacts?.funding ===
                  "paid" && (
                  <p className="text-sm text-navy-blue/75">
                    {m.accountingInvoiceCancelReservationAmounts(
                      {},
                      { locale }
                    )}
                  </p>
                )}
                <ReservationCancellationConsequences
                  form={form}
                  locale={locale}
                />
              </>
            )}
          </>
        )}
        <div className="space-y-1.5">
          <Label htmlFor={eventDateInputId}>
            {m.accountingInvoiceEventDateLabel({}, { locale })}
          </Label>
          <DateInput
            aria-describedby={eventDateHintId}
            disabled={isExecuting}
            id={eventDateInputId}
            label={m.accountingInvoiceEventDateLabel({}, { locale })}
            locale={locale}
            maximum={() => getCurrentWorkspaceDate().toString()}
            minimum={preview.invoiceIssuedOn}
            onChange={(nextValue) => {
              setEventDate(nextValue);
              setRequestId(crypto.randomUUID());
            }}
            value={eventDate}
          />
          <p className="text-xs text-navy-blue/65" id={eventDateHintId}>
            {m.accountingInvoiceEventDateHint({}, { locale })}
          </p>
        </div>

        <DialogFooter>
          <DialogClose asChild>
            <Button
              disabled={isExecuting}
              type="button"
              variant="secondary"
              wrap
            >
              {m.accountingInvoiceCancelKeep({}, { locale })}
            </Button>
          </DialogClose>
          <Button
            disabled={isExecuting}
            tone="burned-orange-ink"
            type="submit"
            wrap
          >
            {submitButtonLabel(mode, isExecuting, locale)}
          </Button>
        </DialogFooter>
      </form>
    </Form>
  );
}
