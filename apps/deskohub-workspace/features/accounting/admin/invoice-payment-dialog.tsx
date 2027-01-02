"use client";

import type { AdministrationInvoiceIdType } from "@deskohub/workspace-admin-api";
import { CircleCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { AdministrationAlert } from "@/features/administration/components";
import { AdministrationDialogContent } from "@/features/administration/dialog-content";
import { m } from "@/features/administration/i18n";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import { FormDateInput } from "@/shared/components/date-time/form-fields";
import { Button } from "@/shared/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/shared/components/ui/dialog";
import {
  Form,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/shared/components/ui/form";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import { markAdministrationInvoicePaid } from "./actions";

/**
 * "Mark as paid" with the date the customer paid, which starts as today in
 * Prague. A recorded payment can't be changed, so the dialog says so.
 */
export function InvoicePayment({
  invoiceId,
  invoiceNumber,
  onPaid,
  remainingAmountLabel,
}: {
  readonly invoiceId: AdministrationInvoiceIdType;
  readonly invoiceNumber: string;
  /** Reports the outcome for the caller to show after the dialog closes. */
  readonly onPaid: (message: string) => void;
  /** Formatted remaining balance when prior partial credit notes reduced the invoice. */
  readonly remainingAmountLabel?: string;
}) {
  const router = useRouter();
  const locale = useRouteLocale();
  const [open, setOpen] = useState(false);
  const [today, setToday] = useState("");
  const [error, setError] = useState<string | null>(null);
  const form = useForm({ defaultValues: { paidOn: "" } });
  const { execute, isExecuting } = useWorkspaceAction(
    markAdministrationInvoicePaid,
    {
      onSuccess: () => {
        setOpen(false);
        onPaid(m.accountingInvoiceMarkPaidSucceeded({}, { locale }));
        router.refresh();
      },
      onError: ({ error: actionError }) => {
        setError(
          actionError.serverError ??
            m.accountingInvoiceMarkPaidFailed({}, { locale })
        );
      },
      onTransportError: () =>
        setError(m.accountingInvoiceMarkPaidInterrupted({}, { locale })),
    }
  );
  return (
    <Dialog
      onOpenChange={(nextOpen) => {
        if (isExecuting) return;
        if (nextOpen) {
          const currentDate = getCurrentWorkspaceDate().toString();
          setToday(currentDate);
          form.reset({ paidOn: currentDate });
          setError(null);
        }
        setOpen(nextOpen);
      }}
      open={open}
    >
      <DialogTrigger asChild>
        <Button type="button" variant="secondary" wrap>
          <CircleCheck aria-hidden className="size-4" />{" "}
          {m.accountingInvoiceMarkPaid({}, { locale })}
        </Button>
      </DialogTrigger>
      <AdministrationDialogContent locale={locale}>
        <DialogHeader>
          <DialogTitle>
            {m.accountingInvoiceMarkPaidTitle({ invoiceNumber }, { locale })}
          </DialogTitle>
          <DialogDescription>
            {remainingAmountLabel
              ? `${m.accountingInvoiceMarkPaidRemainingNote(
                  { remainingAmount: remainingAmountLabel },
                  { locale }
                )} ${m.accountingInvoiceMarkPaidDescription({}, { locale })}`
              : m.accountingInvoiceMarkPaidDescription({}, { locale })}
          </DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form
            aria-busy={isExecuting}
            className="mt-4 space-y-4"
            noValidate
            onSubmit={(event) => {
              void form.handleSubmit(({ paidOn }) => {
                setError(null);
                execute({ invoiceId, paidOn });
              })(event);
            }}
          >
            <FormField
              control={form.control}
              name="paidOn"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>
                    {m.accountingInvoiceFormPaidOn({}, { locale })}
                  </FormLabel>
                  <FormDateInput
                    {...field}
                    label={m.accountingInvoiceFormPaidOn({}, { locale })}
                    maximum={today}
                    required
                  />
                  <FormMessage />
                </FormItem>
              )}
              rules={{
                required: m.accountingInvoiceFormRequired({}, { locale }),
              }}
            />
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
                  {m.administrationConfirmDialogCancel({}, { locale })}
                </Button>
              </DialogClose>
              <Button disabled={isExecuting} type="submit" wrap>
                {isExecuting
                  ? m.accountingInvoiceMarkPaidSubmitting({}, { locale })
                  : m.accountingInvoiceMarkPaid({}, { locale })}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </AdministrationDialogContent>
    </Dialog>
  );
}
