"use client";

import type {
  AdministrationReservationDetailType,
  AdministrationWorkspaceReservationIdType,
} from "@deskohub/workspace-admin-api";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { ReservationInvoiceStanding } from "@/features/accounting/backend/reservation-invoice-standing";
import type { Locale } from "@/features/i18n";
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
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import { cancelAdministrationReservation } from "./actions";
import { m } from "./i18n";
import { AdministrationAlert } from "./notice";
import {
  ReservationCancellationConsequences,
  ReservationCancellationEffects,
  type ReservationCancellationForm,
  type ReservationCancellationFormValues,
  ReservationCancellationInTimeChoice,
  useReservationCancellationForm,
} from "./reservation-cancellation-consequences";
import { ReservationChangeFacts } from "./reservation-change-facts";
import type { ReservationChangeSubject } from "./reservation-change-subject";

/** The reservation's invoice as its cancellation dialog warns about it. */
type ReservationCancellationInvoice = Pick<
  ReservationInvoiceStanding,
  "invoiceNumber" | "state" | "customerNotice"
>;

/** The cancellation already made in Dotypos that cancelling here finishes. */
type DotyposCancellation = NonNullable<
  AdministrationReservationDetailType["dotyposCancellation"]
>;

export function ReservationCancellation({
  canCancel,
  dotyposCancellation,
  invoice,
  reservationId,
  subject,
}: {
  readonly canCancel: boolean;
  readonly dotyposCancellation: DotyposCancellation | null;
  /** The reservation's latest invoice; `null` without one. */
  readonly invoice: ReservationCancellationInvoice | null;
  readonly reservationId: AdministrationWorkspaceReservationIdType;
  readonly subject: ReservationChangeSubject;
}) {
  const router = useRouter();
  const locale = useRouteLocale();
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState<DotyposCancellation | null>(null);
  // A dialog opened to finish a cancellation never turns into one that
  // cancels a booking Dotypos holds again: it keeps what staff saw, and the
  // server refuses that.
  const finishing = dotyposCancellation ?? (open ? opened : null);
  const form = useReservationCancellationForm({
    asksCancelledInTime: finishing?.asksCancelledInTime ?? false,
  });
  const liveInvoice = invoice?.state === "live" ? invoice : null;
  const { execute, isExecuting } = useWorkspaceAction(
    cancelAdministrationReservation,
    {
      onSuccess: ({ data }) => {
        if (!data) return;
        setOpen(false);
        setMessage(
          {
            failed: m.administrationReservationCancellationEmailFailed,
            not_requested:
              m.administrationReservationCancellationEmailNotRequested,
            sent: m.administrationReservationCancellationEmailSent,
          }[data.email]({}, { locale })
        );
        router.refresh();
      },
      onError: ({ error: actionError }) => {
        setError(
          actionError.serverError ??
            m.administrationReservationCancellationFailed({}, { locale })
        );
        // A refusal may come from an invoice the dialog didn't warn about:
        // the refreshed page shows the current warning before a retry.
        router.refresh();
      },
      onTransportError: () =>
        setError(
          m.administrationReservationCancellationInterrupted({}, { locale })
        ),
    }
  );

  if (!canCancel && !message) return null;

  return (
    <div className="space-y-2">
      {canCancel && (
        <ReservationCancellationDialog
          error={error}
          finishing={finishing}
          form={form}
          invoice={liveInvoice}
          isExecuting={isExecuting}
          locale={locale}
          onOpenChange={(nextOpen) => {
            setError(null);
            setOpened(nextOpen ? dotyposCancellation : null);
            setOpen(nextOpen);
          }}
          onSubmit={(values) => {
            setError(null);
            execute({
              // What the dialog warned about, so the server refuses a
              // cancellation whose invoice consequences changed since.
              confirmedConsequences: {
                invoice: liveInvoice !== null,
                customerNotice: liveInvoice?.customerNotice === "owed",
              },
              // The server refuses a booking that changed since.
              ...(subject.factsVersion && {
                confirmedFactsVersion: subject.factsVersion,
              }),
              ...(finishing && {
                dotyposCancellation: {
                  bookingUpdatedAt: finishing.bookingUpdatedAt,
                  ...(finishing.asksCancelledInTime && {
                    cancelledInTime: values.cancelledInTime === "yes",
                  }),
                },
              }),
              reservationId,
              sendCancellationEmail: values.sendCancellationEmail,
            });
          }}
          open={open}
          subject={subject}
        />
      )}
      {message && (
        <AdministrationAlert role="status" status="success">
          {message}
        </AdministrationAlert>
      )}
    </div>
  );
}

/**
 * Asks the operator to confirm the cancellation, and warns that the live
 * invoice is cancelled with it.
 */
function ReservationCancellationDialog({
  error,
  finishing,
  form,
  invoice,
  isExecuting,
  locale,
  onOpenChange,
  onSubmit,
  open,
  subject,
}: {
  readonly error: string | null;
  readonly finishing: DotyposCancellation | null;
  readonly form: ReservationCancellationForm;
  readonly invoice: ReservationCancellationInvoice | null;
  readonly isExecuting: boolean;
  readonly locale: Locale;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmit: (values: ReservationCancellationFormValues) => void;
  readonly open: boolean;
  readonly subject: ReservationChangeSubject;
}) {
  const openLabel = (
    finishing
      ? m.administrationReservationCancellationFinish
      : m.administrationReservationCancellationOpen
  )({}, { locale });
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogTrigger asChild>
        <Button type="button" variant="secondary" wrap>
          {openLabel}
        </Button>
      </DialogTrigger>
      <DialogContent locale={locale}>
        <DialogHeader>
          <DialogTitle>
            {(finishing
              ? m.administrationReservationCancellationFinishTitle
              : m.administrationReservationCancellationTitle)({}, { locale })}
          </DialogTitle>
          <DialogDescription>
            {finishing ? (
              m.administrationReservationCancellationFinishDescription(
                {},
                { locale }
              )
            ) : (
              <ReservationCancellationEffects locale={locale} />
            )}
          </DialogDescription>
        </DialogHeader>
        <ReservationChangeFacts locale={locale} subject={subject} />
        <Form {...form}>
          <form
            aria-label={m.administrationReservationCancellationFormLabel(
              {},
              { locale }
            )}
            className="space-y-3"
            noValidate
            onSubmit={(event) => {
              void form.handleSubmit(onSubmit)(event);
            }}
          >
            {invoice && (
              <AdministrationAlert status="warning">
                <div className="space-y-1">
                  <p>
                    {m.administrationReservationCancellationInvoiceWarning(
                      { invoiceNumber: invoice.invoiceNumber },
                      { locale }
                    )}
                  </p>
                  {invoice.customerNotice === "owed" && (
                    <p>
                      {m.administrationReservationCancellationInvoiceNoticeWarning(
                        {},
                        { locale }
                      )}
                    </p>
                  )}
                </div>
              </AdministrationAlert>
            )}
            {finishing?.asksCancelledInTime && (
              <ReservationCancellationInTimeChoice
                form={form}
                locale={locale}
              />
            )}
            <ReservationCancellationConsequences form={form} locale={locale} />
            <div role="alert">
              {error && (
                <AdministrationAlert status="error">
                  {error}
                </AdministrationAlert>
              )}
            </div>
            <DialogFooter>
              <DialogClose asChild>
                <Button
                  disabled={isExecuting}
                  type="button"
                  variant="secondary"
                  wrap
                >
                  {(finishing
                    ? m.administrationReservationCancellationFinishLater
                    : m.administrationReservationCancellationKeep)(
                    {},
                    { locale }
                  )}
                </Button>
              </DialogClose>
              <Button
                disabled={isExecuting}
                tone="burned-orange-ink"
                type="submit"
                wrap
              >
                {isExecuting
                  ? m.administrationReservationCancellationSubmitting(
                      {},
                      { locale }
                    )
                  : (finishing
                      ? m.administrationReservationCancellationFinish
                      : m.administrationReservationCancellationSubmit)(
                      {},
                      { locale }
                    )}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
