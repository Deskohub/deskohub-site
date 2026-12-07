import type {
  AdministrationCampaignContent,
  AutomationDryRunRow,
  AutomationFlow,
  AutomationPreviewOutcome,
} from "@deskohub/workspace-admin-api";
import { automationPreviewOutcomes } from "@deskohub/workspace-admin-api";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { AdministrationLink } from "@/features/administration/admin-link";
import {
  type AdministrationHref,
  administrationHref,
} from "@/features/administration/administration-href";
import {
  AdministrationAlert,
  AdministrationDetailSection,
  AdministrationFact,
  formatAdministrationDateTime,
} from "@/features/administration/components";
import {
  inactiveAdministrationCustomerName,
  isInactiveAdministrationCustomer,
} from "@/features/administration/customer-name";
import { AdministrationCustomerNameLabel } from "@/features/administration/customer-name-label";
import { m } from "@/features/administration/i18n";
import type { Locale } from "@/features/i18n";
import { Badge } from "@/shared/components/ui/badge";
import { Button } from "@/shared/components/ui/button";
import {
  StatusBadge,
  type StatusTone,
} from "@/shared/components/ui/status-badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/shared/components/ui/table";
import { Tooltip } from "@/shared/components/ui/tooltip";
import { formatCount } from "@/shared/utils/number";
import { upperCaseFirst } from "@/shared/utils/text-case";
import { isPassReminderTrigger } from "../../../automation/automation-triggers";
import type {
  AutomationDryRunCustomerWithLifecycle,
  AutomationDryRunWithLifecycle,
} from "../../../automation/backend/automation-dry-run.service";
import { SentCampaignEmailPreview } from "../../sending/sent-campaign-email-preview";
import { AutomationFrequencyBanner } from "../automation-frequency-banner";
import { automationRunSkipReasonLabel } from "../run-log/automation-run-status";
import { automationStepLabelOrId } from "../run-log/automation-step-label";

const outcomeCopy = {
  "would-send": {
    tone: "positive",
    label: m.emailAutomationActivationOutcomeWouldSend,
  },
  "condition-failed": {
    tone: "neutral",
    label: m.emailAutomationActivationOutcomeConditionFailed,
  },
  "not-in-audience": {
    tone: "neutral",
    label: m.emailAutomationActivationOutcomeNotInAudience,
  },
  "already-active": {
    tone: "neutral",
    label: m.emailAutomationActivationOutcomeAlreadyActive,
  },
  withdrawn: {
    tone: "neutral",
    label: m.emailAutomationActivationOutcomeWithdrawn,
  },
  skipped: {
    tone: "neutral",
    label: m.emailAutomationActivationOutcomeSkipped,
  },
  unavailable: {
    tone: "attention",
    label: m.emailAutomationActivationOutcomeUnavailable,
  },
} as const satisfies Record<
  AutomationPreviewOutcome,
  {
    readonly tone: StatusTone;
    readonly label: typeof m.emailAutomationActivationOutcomeWouldSend;
  }
>;

/** A matching pass draft supplies its forecast date without a schedule frequency. */
const isPassForecast = (dryRun: AutomationDryRunWithLifecycle) =>
  dryRun.kind !== "replay" &&
  dryRun.frequency === null &&
  dryRun.nextFires.length === 1 &&
  dryRun.nextFires[0] === dryRun.asOf;

/**
 * A pass forecast is past from its fire on, when activation takes the
 * following day's instead.
 */
export const isPastPassForecast = (
  dryRun: AutomationDryRunWithLifecycle,
  now: Temporal.Instant
) => isPassForecast(dryRun) && Temporal.Instant.compare(dryRun.asOf, now) <= 0;

/** Why a page of the dry run has no rows: past the end, or none at all. */
const noRowsLabel = ({
  cursor,
  pastForecast,
  replay,
  locale,
}: {
  readonly cursor: string | undefined;
  readonly pastForecast: boolean;
  readonly replay: boolean;
  readonly locale: Locale;
}) => {
  if (cursor) return m.emailAutomationActivationNoMoreRows({}, { locale });
  if (replay) return m.emailAutomationActivationNoReplayRows({}, { locale });
  return pastForecast
    ? m.emailAutomationActivationNoPastEntrants({}, { locale })
    : m.emailAutomationActivationNoEntrants({}, { locale });
};

/**
 * What a dry run found: counts by outcome, the replayed events or the next
 * fire's entrants with their flags, and the rendered email per locale.
 * A pass forecast whose fire passed by `now` reads as a past forecast.
 * Everything is formatted here on the server, in Prague time.
 */
export function AutomationDryRunResults({
  content,
  cursor,
  dryRun,
  flow,
  locale,
  now,
}: {
  readonly content: AdministrationCampaignContent;
  readonly cursor: string | undefined;
  readonly dryRun: AutomationDryRunWithLifecycle;
  /** The working copy the dry run evaluated, which names its steps. */
  readonly flow: AutomationFlow | null;
  readonly locale: Locale;
  readonly now: Temporal.Instant;
}) {
  const replay = dryRun.kind === "replay";
  const passForecast = isPassForecast(dryRun);
  const pastForecast = isPastPassForecast(dryRun, now);
  return (
    <div className="space-y-6">
      <DryRunSummary
        dryRun={dryRun}
        locale={locale}
        passForecast={passForecast}
        pastForecast={pastForecast}
        replay={replay}
      />
      <DryRunRowsSection
        cursor={cursor}
        dryRun={dryRun}
        flow={flow}
        locale={locale}
        pastForecast={pastForecast}
        replay={replay}
      />
      <DryRunEmails
        content={content}
        dryRun={dryRun}
        example={flow !== null && isPassReminderTrigger(flow.trigger)}
        locale={locale}
      />
    </div>
  );
}

/** The counts by outcome, what the dry run covered, and its truncation. */
function DryRunSummary({
  dryRun,
  locale,
  passForecast,
  pastForecast,
  replay,
}: {
  readonly dryRun: AutomationDryRunWithLifecycle;
  readonly locale: Locale;
  readonly passForecast: boolean;
  readonly pastForecast: boolean;
  readonly replay: boolean;
}) {
  return (
    <AdministrationDetailSection
      title={m.emailAutomationActivationResultsTitle({}, { locale })}
    >
      <div className="space-y-5">
        {passForecast && (
          <p className="text-navy-blue/70 text-sm leading-6">
            {m.emailAutomationActivationPassForecastCounts({}, { locale })}
          </p>
        )}
        <dl className="grid grid-cols-2 gap-4 max-sm:[&>div]:flex max-sm:[&>div]:flex-col max-sm:[&>div]:justify-between sm:grid-cols-3">
          {automationPreviewOutcomes.map((outcome) => (
            <AdministrationFact
              key={outcome}
              label={outcomeCopy[outcome].label({}, { locale })}
              value={formatCount(dryRun.counts[outcome], locale)}
              valueClassName="text-2xl"
            />
          ))}
        </dl>
        {replay ? (
          <ReplayScope dryRun={dryRun} locale={locale} />
        ) : (
          <ScheduleFires
            dryRun={dryRun}
            locale={locale}
            pastForecast={pastForecast}
          />
        )}
        {dryRun.truncated && dryRun.eventsTotal !== null && (
          <AdministrationAlert status="warning">
            {m.emailAutomationActivationTruncated(
              { total: formatCount(dryRun.eventsTotal, locale) },
              { locale }
            )}
          </AdministrationAlert>
        )}
      </div>
    </AdministrationDetailSection>
  );
}

/** The events a replay evaluated, and whether it read current profiles. */
function ReplayScope({
  dryRun,
  locale,
}: {
  readonly dryRun: AutomationDryRunWithLifecycle;
  readonly locale: Locale;
}) {
  return (
    <div className="space-y-2 text-navy-blue/70 text-sm leading-6">
      <p>
        {m.emailAutomationActivationReplayScope(
          { asOf: formatAdministrationDateTime(dryRun.asOf, locale) },
          { locale }
        )}
      </p>
      {dryRun.profileFactsAreCurrent && (
        <p>{m.emailAutomationActivationProfileFactsCurrent({}, { locale })}</p>
      )}
    </div>
  );
}

/** A schedule's frequency warning and its next fires, the first emphasized. */
function ScheduleFires({
  dryRun,
  locale,
  pastForecast,
}: {
  readonly dryRun: AutomationDryRunWithLifecycle;
  readonly locale: Locale;
  readonly pastForecast: boolean;
}) {
  return (
    <div className="space-y-4">
      {dryRun.frequency && (
        <AutomationFrequencyBanner
          frequency={dryRun.frequency}
          locale={locale}
        />
      )}
      <div>
        <h3 className="font-semibold text-sm">
          {pastForecast
            ? m.emailAutomationActivationPastFireTitle({}, { locale })
            : m.emailAutomationActivationNextFiresTitle({}, { locale })}
        </h3>
        <ol className="mt-2 flex flex-wrap gap-2">
          {dryRun.nextFires.map((fire, index) => (
            <li key={fire}>
              <Badge variant={index === 0 ? "emphasis" : "subtle"}>
                {formatAdministrationDateTime(fire, locale)}
              </Badge>
            </li>
          ))}
        </ol>
        <p className="mt-2 text-navy-blue/60 text-xs">
          {m.emailAutomationActivationPragueTime({}, { locale })}
        </p>
      </div>
    </div>
  );
}

/** The replayed events or the next fire's entrants, a page at a time. */
function DryRunRowsSection({
  cursor,
  dryRun,
  flow,
  locale,
  pastForecast,
  replay,
}: {
  readonly cursor: string | undefined;
  readonly dryRun: AutomationDryRunWithLifecycle;
  readonly flow: AutomationFlow | null;
  readonly locale: Locale;
  readonly pastForecast: boolean;
  readonly replay: boolean;
}) {
  const entrantsTitle = pastForecast
    ? m.emailAutomationActivationPastEntrantsTitle
    : m.emailAutomationActivationEntrantsTitle;
  return (
    <AdministrationDetailSection
      title={
        replay
          ? m.emailAutomationActivationReplayRowsTitle({}, { locale })
          : entrantsTitle(
              {
                fire: formatAdministrationDateTime(dryRun.asOf, locale),
              },
              { locale }
            )
      }
    >
      {dryRun.rows.length === 0 ? (
        <p className="text-navy-blue/65 text-sm">
          {noRowsLabel({ cursor, pastForecast, replay, locale })}
        </p>
      ) : (
        <DryRunRows
          dryRun={dryRun}
          flow={flow}
          locale={locale}
          replay={replay}
        />
      )}
      <DryRunPages cursor={cursor} dryRun={dryRun} locale={locale} />
    </AdministrationDetailSection>
  );
}

/** Back to the first page from a later one, and on to the next. */
function DryRunPages({
  cursor,
  dryRun,
  locale,
}: {
  readonly cursor: string | undefined;
  readonly dryRun: AutomationDryRunWithLifecycle;
  readonly locale: Locale;
}) {
  if (!(cursor || dryRun.nextCursor)) return null;
  const pageHref = (pageCursor?: string): AdministrationHref =>
    `${administrationHref(
      "/[locale]/admin/email-campaigns/[campaignId]/preview",
      { campaignId: dryRun.campaignId }
    )}?${new URLSearchParams({
      preview: dryRun.previewId,
      ...(pageCursor && { cursor: pageCursor }),
    })}`;
  return (
    <nav
      aria-label={m.emailAutomationActivationPagesLabel({}, { locale })}
      className="mt-4 flex flex-wrap justify-between gap-2"
    >
      {cursor ? (
        <Button asChild size="sm" variant="secondary">
          <AdministrationLink href={pageHref()}>
            <ChevronLeft aria-hidden className="size-4" />
            {m.emailAutomationActivationFirstPage({}, { locale })}
          </AdministrationLink>
        </Button>
      ) : (
        <span />
      )}
      {dryRun.nextCursor && (
        <Button asChild size="sm" variant="secondary">
          <AdministrationLink href={pageHref(dryRun.nextCursor)}>
            {m.emailAutomationActivationNextPage({}, { locale })}
            <ChevronRight aria-hidden className="size-4" />
          </AdministrationLink>
        </Button>
      )}
    </nav>
  );
}

/** The working copy's email in each locale it covers. */
function DryRunEmails({
  content,
  dryRun,
  example,
  locale,
}: {
  readonly content: AdministrationCampaignContent;
  readonly dryRun: AutomationDryRunWithLifecycle;
  readonly example: boolean;
  readonly locale: Locale;
}) {
  if (dryRun.emails.length === 0) return null;
  return (
    <AdministrationDetailSection
      title={
        example
          ? m.emailAutomationActivationExampleEmailTitle({}, { locale })
          : m.emailAutomationActivationEmailTitle({}, { locale })
      }
    >
      <SentCampaignEmailPreview
        emails={dryRun.emails.map((email) => ({
          locale: email.locale,
          subject: email.subject,
          preheader: email.preheader ?? content[email.locale]?.preheader ?? "",
          html: email.html,
        }))}
      />
    </AdministrationDetailSection>
  );
}

/**
 * A row's customer by name, else email, else id, with the email under a
 * name. A deleted or expired customer shows the administration placeholder.
 */
const dryRunCustomerLabel = (
  customer: AutomationDryRunCustomerWithLifecycle | undefined,
  customerId: string,
  locale: Locale
): { readonly name: ReactNode; readonly detail: string | null } =>
  customer && isInactiveAdministrationCustomer(customer)
    ? {
        name: (
          <AdministrationCustomerNameLabel
            customer={inactiveAdministrationCustomerName(customer.lifecycle)}
            locale={locale}
          />
        ),
        detail: null,
      }
    : {
        name: customer?.name ?? customer?.email ?? customerId,
        detail: customer?.name ? customer.email : null,
      };

function DryRunRows({
  dryRun,
  flow,
  locale,
  replay,
}: {
  readonly dryRun: AutomationDryRunWithLifecycle;
  readonly flow: AutomationFlow | null;
  readonly locale: Locale;
  readonly replay: boolean;
}) {
  const customers = new Map(
    dryRun.customers.map((customer) => [customer.customerId, customer])
  );
  const rows = dryRun.rows.map((row) => {
    const customer = customers.get(row.customerId);
    return {
      key: `${row.triggerAt}:${row.customerId}:${row.customerEventId ?? ""}`,
      row,
      ...dryRunCustomerLabel(customer, row.customerId, locale),
      triggeredAt: formatAdministrationDateTime(row.triggerAt, locale),
      sendAt: row.sendAt && formatAdministrationDateTime(row.sendAt, locale),
    };
  });
  return (
    <>
      <ul
        aria-label={m.emailAutomationActivationRowsLabel({}, { locale })}
        className="divide-y divide-navy-blue/10 sm:hidden"
      >
        {rows.map(({ key, row, name, detail, triggeredAt, sendAt }) => (
          <li className="space-y-1.5 py-3 text-sm" key={key}>
            <div className="flex flex-col items-start gap-1.5">
              <CustomerCell detail={detail} name={name} />
              <OutcomeCell flow={flow} locale={locale} row={row} />
            </div>
            {replay && (
              <p className="text-navy-blue/65">
                {m.emailAutomationActivationRowTriggered(
                  { date: triggeredAt },
                  { locale }
                )}
              </p>
            )}
            {sendAt && (
              <p className="text-navy-blue/65">
                {m.emailAutomationActivationRowSendAt(
                  { date: sendAt },
                  { locale }
                )}
              </p>
            )}
          </li>
        ))}
      </ul>
      <div className="hidden sm:block">
        <Table
          aria-label={m.emailAutomationActivationRowsLabel({}, { locale })}
        >
          <TableHeader>
            <TableRow>
              {replay && (
                <TableHead>
                  {m.emailAutomationActivationColumnTriggered({}, { locale })}
                </TableHead>
              )}
              <TableHead>
                {m.emailAutomationActivationColumnCustomer({}, { locale })}
              </TableHead>
              <TableHead>
                {m.emailAutomationActivationColumnOutcome({}, { locale })}
              </TableHead>
              <TableHead>
                {m.emailAutomationActivationColumnSendAt({}, { locale })}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map(({ key, row, name, detail, triggeredAt, sendAt }) => (
              <TableRow key={key}>
                {replay && (
                  <TableCell>
                    <span className="whitespace-nowrap">{triggeredAt}</span>
                  </TableCell>
                )}
                <TableCell>
                  <CustomerCell detail={detail} name={name} />
                </TableCell>
                <TableCell>
                  <OutcomeCell flow={flow} locale={locale} row={row} />
                </TableCell>
                <TableCell>
                  <span className="whitespace-nowrap">
                    {sendAt ?? <span className="text-navy-blue/40">—</span>}
                  </span>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </>
  );
}

function CustomerCell({
  detail,
  name,
}: {
  readonly detail: string | null;
  readonly name: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <p className="truncate font-medium">{name}</p>
      {detail && <p className="truncate text-navy-blue/60 text-xs">{detail}</p>}
    </div>
  );
}

function OutcomeCell({
  flow,
  locale,
  row,
}: {
  readonly flow: AutomationFlow | null;
  readonly locale: Locale;
  readonly row: AutomationDryRunRow;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <StatusBadge tone={outcomeCopy[row.outcome].tone}>
        {outcomeCopy[row.outcome].label({}, { locale })}
      </StatusBadge>
      {row.outcome !== "would-send" && row.stepId && (
        <span className="text-navy-blue/60 text-xs">
          {automationStepLabelOrId({ flow, stepId: row.stepId, locale })}
        </span>
      )}
      {row.outcome === "skipped" && row.skipReason && (
        <span className="text-navy-blue/60 text-xs">
          {upperCaseFirst(
            automationRunSkipReasonLabel(row.skipReason, locale),
            locale
          )}
        </span>
      )}
      {row.projected && (
        <RowFlag
          description={m.emailAutomationActivationFlagProjectedHint(
            {},
            { locale }
          )}
          label={m.emailAutomationActivationFlagProjected({}, { locale })}
        />
      )}
      {row.reservationStatusesApproximate && (
        <RowFlag
          description={m.emailAutomationActivationFlagApproximateHint(
            {},
            { locale }
          )}
          label={m.emailAutomationActivationFlagApproximate({}, { locale })}
        />
      )}
    </div>
  );
}

function RowFlag({
  description,
  label,
}: {
  readonly description: string;
  readonly label: string;
}) {
  return (
    <Tooltip
      contentClassName="max-w-xs"
      trigger={
        <span className="cursor-help">
          <Badge tabIndex={0} variant="subtle">
            {label}
          </Badge>
        </span>
      }
    >
      {description}
    </Tooltip>
  );
}
