import "server-only";

import { Layer } from "effect";
import { connection } from "next/server";
import { cache } from "react";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  formatAdministrationDateTime,
  formatAdministrationPlainDate,
} from "@/features/administration/formatters";
import { m } from "@/features/administration/i18n";
import { AdministrationAlert } from "@/features/administration/notice";
import { runAdministrationPage } from "@/features/administrators/server/administration-request.server";
import type { Locale } from "@/features/i18n";
import { getWorkspaceDate } from "@/features/reservation/reservation-date";
import { CoworkPassesReleaseGateForRun } from "../backend/cowork-passes-release-gate";
import { readPassActionData } from "./pass-action-data.server";
import { GrantPassDialog, PassAdjustmentDialogs } from "./pass-action-dialogs";

const loadPassActionData = cache((passId: string) =>
  runAdministrationPage(
    "administration.load-pass-actions",
    readPassActionData(passId),
    Layer.mergeAll(WorkspaceDatabase.Default, CoworkPassesReleaseGateForRun)
  )
);

export async function PassAdministrationActions({
  passId,
}: {
  readonly passId: string;
}) {
  const { adjustment } = await loadPassActionData(passId);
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

export async function PassAdministrationAudit({
  passId,
  locale,
}: {
  readonly passId: string;
  readonly locale: Locale;
}) {
  const { audit } = await loadPassActionData(passId);
  const labels = {
    cancel: m.passActionsCancel,
    grant: m.passActionsGrant,
    reassign: m.passActionsReassign,
    validity: m.passActionsValidity,
  };
  if (!audit.length) return null;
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
              {labels[event.change._tag]({}, { locale })}
            </p>
            <p className="text-sm text-muted-foreground">
              {formatAdministrationDateTime(
                event.requestedAt.toString(),
                locale
              )}
            </p>
            <p className="break-words text-sm">{event.reason}</p>
            {!event.completedAt && (
              <AdministrationAlert
                status={event.failedAt ? "error" : "warning"}
              >
                {event.failedAt
                  ? m.passActionsFailed({}, { locale })
                  : m.passActionsPending({}, { locale })}
              </AdministrationAlert>
            )}
            {!!event.transferProgress?.conflicts.length && (
              <AdministrationAlert status="error">
                {m.passActionsTransferConflict(
                  {
                    dates: event.transferProgress.conflicts
                      .map((date) =>
                        formatAdministrationPlainDate(date, locale)
                      )
                      .join(", "),
                  },
                  { locale }
                )}
              </AdministrationAlert>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
