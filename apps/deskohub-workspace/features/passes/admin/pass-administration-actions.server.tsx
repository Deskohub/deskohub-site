import "server-only";

import { connection } from "next/server";
import {
  formatAdministrationDateTime,
  formatAdministrationPlainDate,
} from "@/features/administration/formatters";
import { m } from "@/features/administration/i18n";
import { AdministrationAlert } from "@/features/administration/notice";
import type { Locale } from "@/features/i18n";
import { getWorkspaceDate } from "@/features/reservation/reservation-date";
import { GrantPassDialog, PassAdjustmentDialogs } from "./pass-action-dialogs";
import { passChangeLabels } from "./pass-change-labels";
import type { AdminPassDetail } from "./pass-reads";
import { UndecidedPackBookings } from "./undecided-pack-bookings";

type PassActions = NonNullable<AdminPassDetail["actions"]>;

export function PassAdministrationActions({
  adjustment,
}: {
  readonly adjustment: PassActions["adjustment"];
}) {
  return adjustment && <PassAdjustmentDialogs pass={adjustment} />;
}

export async function AdminGrantPass({
  initialEmail,
  initialName,
}: {
  readonly initialEmail?: string;
  readonly initialName?: string;
}) {
  await connection();
  return (
    <GrantPassDialog
      initialEmail={initialEmail}
      initialName={initialName}
      today={getWorkspaceDate(Temporal.Now.instant()).toString()}
    />
  );
}

export function PassAdministrationAudit({
  audit,
  locale,
}: {
  readonly audit: PassActions["audit"];
  readonly locale: Locale;
}) {
  const lostDayNotices = [
    ["givenAway", m.passActionsBookingsGivenAway],
    ["cancelled", m.passActionsBookingsCancelled],
    ["passed", m.passActionsBookingsPassed],
  ] as const;
  if (!audit.length) return null;
  const formatDates = (dates: readonly string[]) =>
    dates.map((date) => formatAdministrationPlainDate(date, locale)).join(", ");
  return (
    <section
      className="space-y-3 rounded-xl border p-4"
      aria-label={m.passActionsHistory({}, { locale })}
    >
      <h2 className="text-lg font-semibold">
        {m.passActionsHistory({}, { locale })}
      </h2>
      <ul className="divide-y">
        {audit.map((event) => (
          <li key={event.requestId} className="grid gap-1 py-2">
            <p className="font-medium">
              {passChangeLabels[event.change]({}, { locale })}
            </p>
            <p className="text-sm text-muted-foreground">
              {formatAdministrationDateTime(event.requestedAt, locale)}
            </p>
            <p className="break-words text-sm">{event.reason}</p>
            {event.status !== "completed" && (
              <AdministrationAlert
                status={event.status === "failed" ? "error" : "warning"}
              >
                {event.status === "failed"
                  ? m.passActionsFailed({}, { locale })
                  : m.passActionsPending({}, { locale })}
              </AdministrationAlert>
            )}
            {event.conflicts.length > 0 && (
              <AdministrationAlert status="error">
                {m.passActionsBookingConflict(
                  { dates: formatDates(event.conflicts) },
                  { locale }
                )}
              </AdministrationAlert>
            )}
            {event.undecided.length > 0 && (
              <AdministrationAlert status="error">
                <UndecidedPackBookings
                  bookings={event.undecided}
                  locale={locale}
                />
              </AdministrationAlert>
            )}
            {lostDayNotices.map(([reason, message]) => {
              const dates = event[reason];
              return (
                dates.length > 0 && (
                  <AdministrationAlert key={reason} status="warning">
                    {message({ dates: formatDates(dates) }, { locale })}
                  </AdministrationAlert>
                )
              );
            })}
          </li>
        ))}
      </ul>
    </section>
  );
}
