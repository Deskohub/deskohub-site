"use client";

import type { AdministrationWorkspaceReservationIdType } from "@deskohub/workspace-admin-api";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { Locale } from "@/features/i18n";
import { Button } from "@/shared/components/ui/button";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { cn } from "@/shared/utils";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import type { AdministrationReservationDetail } from "./administration.service";
import type { ReservationRestorationInput } from "./contracts";
import { m } from "./i18n";
import { AdministrationAlert, type AdministrationNotice } from "./notice";
import {
  getRestorationInvoiceNotices,
  type ReservationRestorationAction,
  type ReservationRestorationResult,
} from "./reservation-restoration";

/** What an earlier restore of the reservation still owes its customer. */
type OwedRestorationItems = NonNullable<
  AdministrationReservationDetail["restorationOwed"]
>;

const getOwedRestorationNotices = (
  result: ReservationRestorationResult,
  declinedEmail: boolean,
  locale: Locale
): readonly AdministrationNotice[] => {
  const notices: AdministrationNotice[] = [];
  if (result.email === "sent") {
    notices.push({
      status: "success",
      message: m.administrationReservationRestorationOwedEmailSent(
        {},
        { locale }
      ),
    });
  } else if (result.email === "failed") {
    notices.push({
      status: "warning",
      message: m.administrationReservationRestorationOwedEmailFailed(
        {},
        { locale }
      ),
    });
  } else if (declinedEmail) {
    notices.push({
      status: "success",
      message: m.administrationReservationRestorationOwedEmailDeclined(
        {},
        { locale }
      ),
    });
  }
  notices.push(...getRestorationInvoiceNotices(result.invoice, locale));
  // Someone else settled it since the page loaded.
  return notices.length > 0
    ? notices
    : [
        {
          status: "success",
          message: m.administrationReservationRestorationAlreadyRestored(
            {},
            { locale }
          ),
        },
      ];
};

/**
 * Shows what an earlier restore still owes the customer, and settles it by
 * restoring the reservation again: sends the email or ends it unsent, and
 * issues the invoice.
 */
export function OwedRestoration({
  owed,
  reservationId,
  restoreReservation,
}: {
  /** Null when nothing is owed. */
  readonly owed: OwedRestorationItems | null;
  readonly reservationId: AdministrationWorkspaceReservationIdType;
  readonly restoreReservation: ReservationRestorationAction;
}) {
  const router = useRouter();
  const locale = useRouteLocale();
  const [notices, setNotices] = useState<readonly AdministrationNotice[]>([]);
  const { execute, isExecuting } = useWorkspaceAction(restoreReservation, {
    onSuccess: ({ data, input }) => {
      if (!data) return;
      setNotices(
        getOwedRestorationNotices(
          data,
          input.declineOwedRestorationEmail === true,
          locale
        )
      );
      router.refresh();
    },
    onError: ({ error }) => {
      setNotices([
        {
          status: "error",
          message:
            error.serverError ??
            m.administrationReservationRestorationFailed({}, { locale }),
        },
      ]);
      router.refresh();
    },
    onTransportError: () =>
      setNotices([
        {
          status: "error",
          message: m.administrationReservationRestorationInterrupted(
            {},
            { locale }
          ),
        },
      ]),
  });
  const settle = (
    email: Pick<
      ReservationRestorationInput,
      "declineOwedRestorationEmail" | "sendRestorationEmail"
    >
  ) => {
    setNotices([]);
    execute({ reservationId, acknowledgeRefundedPayment: false, ...email });
  };

  return (
    <div className={cn("space-y-2", (owed || notices.length > 0) && "mb-5")}>
      {owed && (
        <AdministrationAlert status="warning">
          <p className="font-semibold">
            {m.administrationReservationStatusNoteRestorationUnfinished(
              {},
              { locale }
            )}
          </p>
          {owed.email && (
            <p>
              {m.administrationReservationRestorationOwedEmail({}, { locale })}
            </p>
          )}
          {owed.invoice && (
            <p>
              {(owed.email
                ? m.administrationReservationRestorationOwedInvoiceWithEmail
                : m.administrationReservationRestorationOwedInvoice)(
                {},
                { locale }
              )}
            </p>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              disabled={isExecuting}
              onClick={() => settle({ sendRestorationEmail: owed.email })}
              size="sm"
              type="button"
              wrap
            >
              {(owed.email
                ? m.administrationReservationRestorationOwedEmailSend
                : m.administrationReservationRestorationOwedInvoiceIssue)(
                {},
                { locale }
              )}
            </Button>
            {owed.email && (
              <Button
                disabled={isExecuting}
                onClick={() =>
                  settle({
                    declineOwedRestorationEmail: true,
                    sendRestorationEmail: false,
                  })
                }
                size="sm"
                type="button"
                variant="secondary"
                wrap
              >
                {m.administrationReservationRestorationOwedEmailDecline(
                  {},
                  { locale }
                )}
              </Button>
            )}
          </div>
        </AdministrationAlert>
      )}
      <div className="space-y-2" role="status">
        {notices.map(({ message, status }) => (
          <AdministrationAlert
            key={message}
            role={status === "error" ? "alert" : undefined}
            status={status}
          >
            {message}
          </AdministrationAlert>
        ))}
      </div>
    </div>
  );
}
