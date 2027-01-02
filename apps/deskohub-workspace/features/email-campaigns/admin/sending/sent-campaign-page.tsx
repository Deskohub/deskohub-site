import {
  AdministrationAlert,
  AdministrationDetailSection,
  AdministrationFact,
  AdministrationPage,
  AdministrationPageHeader,
  formatAdministrationDateTime,
} from "@/features/administration/components";
import { m } from "@/features/administration/i18n";
import type { Locale } from "@/features/i18n";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import { formatCount } from "@/shared/utils/number";
import { campaignRecipientStatuses } from "../../campaign-states";
import {
  type AudienceValueLookups,
  describeAudienceFilter,
  hasPeriodEndingAtEvaluation,
} from "../audience-filter-summary";
import { loadAudienceValueLookups } from "../audiences/audience-value-lookups.server";
import {
  CampaignPurposeBadge,
  CampaignRecipientStatusBadge,
  CampaignStatusBadge,
} from "../campaign-list/campaign-badges";
import type { OnceCampaignDetail } from "../campaign-page-data.server";
import { areCampaignExecutionControlsAvailable } from "../installed-campaign-controls.server";
import { loadSentCampaign } from "./sent-campaign.server";
import { SentCampaignActions } from "./sent-campaign-actions";
import { loadSentCampaignEmails } from "./sent-campaign-email.server";
import { SentCampaignEmailPreview } from "./sent-campaign-email-preview";
import { SentRecipientTable } from "./sent-recipient-table";

/** The read-only view of a campaign that left Draft. */
export async function SentCampaignPage({
  campaign,
}: {
  readonly campaign: OnceCampaignDetail;
}) {
  const [{ send, audienceTitle }, lookups, emails, locale] = await Promise.all([
    loadSentCampaign(campaign.id),
    loadAudienceValueLookups(),
    loadSentCampaignEmails(campaign),
    getRequestLocale(),
  ]);
  const allowRetry = areCampaignExecutionControlsAvailable();
  return (
    <AdministrationPage>
      <AdministrationPageHeader
        actions={
          <SentCampaignActions
            campaignId={campaign.id}
            retryable={allowRetry && campaign.status === "failed"}
            unconfirmedCount={send?.counts.unconfirmed ?? 0}
          />
        }
        eyebrow={m.emailCampaignsSentEyebrow({}, { locale })}
        title={campaign.title}
      />
      <div className="space-y-6">
        {(campaign.status !== "failed" || allowRetry) && (
          <SentCampaignStatusNotice locale={locale} status={campaign.status} />
        )}
        <SentCampaignFacts campaign={campaign} locale={locale} send={send} />
        <SentCampaignAudience
          audienceTitle={audienceTitle}
          locale={locale}
          lookups={lookups}
          send={send}
        />
        <AdministrationDetailSection
          title={m.emailCampaignsSentContentTitle({}, { locale })}
        >
          <SentCampaignEmailPreview emails={emails} />
        </AdministrationDetailSection>
        {send && (
          <SentCampaignDelivery
            allowRetry={allowRetry}
            locale={locale}
            send={send}
          />
        )}
      </div>
    </AdministrationPage>
  );
}

type SentCampaignSend = Awaited<ReturnType<typeof loadSentCampaign>>["send"];

/** Says a send is still under way or failed; a sent campaign needs no notice. */
function SentCampaignStatusNotice({
  locale,
  status,
}: {
  readonly locale: Locale;
  readonly status: OnceCampaignDetail["status"];
}) {
  return {
    draft: null,
    sending: (
      <AdministrationAlert status="warning">
        {m.emailCampaignsSentSendingNotice({}, { locale })}
      </AdministrationAlert>
    ),
    sent: null,
    failed: (
      <AdministrationAlert status="error">
        {m.emailCampaignsSentFailedNotice({}, { locale })}
      </AdministrationAlert>
    ),
  }[status];
}

/** The campaign's status, purpose, and when its send started and completed. */
function SentCampaignFacts({
  campaign,
  locale,
  send,
}: {
  readonly campaign: OnceCampaignDetail;
  readonly locale: Locale;
  readonly send: SentCampaignSend;
}) {
  const sentAt = send && formatAdministrationDateTime(send.createdAt, locale);
  return (
    <AdministrationDetailSection
      title={m.emailCampaignsSentCampaignTitle({}, { locale })}
    >
      <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <AdministrationFact
          label={m.emailCampaignsSentStatus({}, { locale })}
          value={
            <CampaignStatusBadge locale={locale} status={campaign.status} />
          }
        />
        <AdministrationFact
          label={m.emailCampaignsSentPurpose({}, { locale })}
          value={
            <CampaignPurposeBadge locale={locale} purpose={campaign.purpose} />
          }
        />
        <AdministrationFact
          label={m.emailCampaignsSentSentAt({}, { locale })}
          value={
            sentAt ?? m.emailCampaignsSentSentAtNotRecorded({}, { locale })
          }
        />
        <AdministrationFact
          label={m.emailCampaignsSentCompletedAt({}, { locale })}
          value={
            send?.completedAt
              ? formatAdministrationDateTime(send.completedAt, locale)
              : m.emailCampaignsSentCompletedAtPending({}, { locale })
          }
        />
      </dl>
    </AdministrationDetailSection>
  );
}

/** The audience the send snapshotted and its filter as of the send. */
function SentCampaignAudience({
  audienceTitle,
  locale,
  lookups,
  send,
}: {
  readonly audienceTitle: string | null;
  readonly locale: Locale;
  readonly lookups: AudienceValueLookups;
  readonly send: SentCampaignSend;
}) {
  return (
    <AdministrationDetailSection
      title={m.emailCampaignsSentAudienceTitle({}, { locale })}
    >
      {send ? (
        <dl className="grid gap-4 sm:grid-cols-2">
          <AdministrationFact
            label={m.emailCampaignsSentAudience({}, { locale })}
            value={
              audienceTitle ??
              m.emailCampaignsSentAudienceDeleted({}, { locale })
            }
          />
          <AdministrationFact
            label={m.emailCampaignsSentAudienceFilter({}, { locale })}
            value={
              hasPeriodEndingAtEvaluation(send.audienceFilter)
                ? m.emailCampaignsSentAudienceFilterCountedBack(
                    {
                      filter: describeAudienceFilter(
                        send.audienceFilter,
                        locale,
                        lookups
                      ),
                      sentAt: formatAdministrationDateTime(
                        send.createdAt.toString(),
                        locale
                      ),
                    },
                    { locale }
                  )
                : m.emailCampaignsSentAudienceFilterSummary(
                    {
                      filter: describeAudienceFilter(
                        send.audienceFilter,
                        locale,
                        lookups
                      ),
                    },
                    { locale }
                  )
            }
          />
        </dl>
      ) : (
        <p className="text-sm text-navy-blue/65">
          {m.emailCampaignsSentNoSendRecorded({}, { locale })}
        </p>
      )}
    </AdministrationDetailSection>
  );
}

/** How many recipients the send reached per status, and each recipient. */
function SentCampaignDelivery({
  allowRetry,
  locale,
  send,
}: {
  readonly allowRetry: boolean;
  readonly locale: Locale;
  readonly send: NonNullable<SentCampaignSend>;
}) {
  return (
    <>
      <AdministrationDetailSection
        title={m.emailCampaignsSentDeliveryTitle({}, { locale })}
      >
        <p className="text-2xl font-semibold">
          {m.emailCampaignsSentDeliveryRecipientCount(
            { count: send.recipients.length },
            { locale }
          )}
        </p>
        <ul className="mt-4 flex flex-wrap gap-x-6 gap-y-3">
          {campaignRecipientStatuses.map((status) => (
            <li className="flex items-center gap-2" key={status}>
              <CampaignRecipientStatusBadge locale={locale} status={status} />
              <span className="text-lg font-semibold tabular-nums">
                {formatCount(send.counts[status], locale)}
              </span>
            </li>
          ))}
        </ul>
        {allowRetry && send.counts.unconfirmed > 0 && (
          <p className="mt-4 max-w-prose text-sm text-navy-blue/65">
            {m.emailCampaignsSentDeliveryUnconfirmedNote({}, { locale })}
          </p>
        )}
      </AdministrationDetailSection>
      <AdministrationDetailSection
        title={m.emailCampaignsSentRecipientsTitle({}, { locale })}
      >
        <SentRecipientTable
          recipients={send.recipients.map((recipient) => ({
            dotyposCustomerId: recipient.customerId,
            locale: recipient.locale,
            status: recipient.status,
            skipReason: recipient.skipReason,
            statusUpdatedAt: recipient.statusUpdatedAt,
            statusSince: formatAdministrationDateTime(
              recipient.statusUpdatedAt,
              locale
            ),
          }))}
        />
      </AdministrationDetailSection>
    </>
  );
}
