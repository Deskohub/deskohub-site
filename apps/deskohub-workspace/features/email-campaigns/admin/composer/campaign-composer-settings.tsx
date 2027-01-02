"use client";

import { EmailId } from "@deskohub/workspace-admin-api";
import { useId } from "react";
import { AdministrationLink } from "@/features/administration/admin-link";
import { administrationHref } from "@/features/administration/administration-href";
import { m } from "@/features/administration/i18n";
import type { Locale } from "@/features/i18n";
import { ChoiceCard } from "@/shared/components/ui/choice-card";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/shared/components/ui/form";
import { Input } from "@/shared/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/shared/components/ui/select";
import { textLink } from "@/shared/components/ui/text-link";
import type { CampaignPurpose } from "../../body/campaign-content";
import type { CampaignDelivery } from "../../campaign-states";
import type { AudienceOption } from "../audiences/audience-page-data.server";
import { CampaignPurposeBadge } from "../campaign-list/campaign-badges";
import type {
  CampaignComposerPublishedEmail,
  CampaignComposerTemplate,
} from "./campaign-composer";
import type { CampaignComposerControl } from "./campaign-composer-form";
import { CampaignTemplatePreview } from "./campaign-template-preview";

const purposeOptions: ReadonlyArray<{
  readonly value: CampaignPurpose;
  readonly label: typeof m.emailCampaignsComposerPurposeMarketing;
  readonly description: typeof m.emailCampaignsComposerPurposeMarketingDescription;
}> = [
  {
    value: "marketing",
    label: m.emailCampaignsComposerPurposeMarketing,
    description: m.emailCampaignsComposerPurposeMarketingDescription,
  },
  {
    value: "operational",
    label: m.emailCampaignsComposerPurposeOperational,
    description: m.emailCampaignsComposerPurposeOperationalDescription,
  },
];

const deliveryOptions: ReadonlyArray<{
  readonly value: CampaignDelivery;
  readonly label: typeof m.emailAutomationsComposerDeliveryOnce;
  readonly description: typeof m.emailAutomationsComposerDeliveryOnceDescription;
}> = [
  {
    value: "once",
    label: m.emailAutomationsComposerDeliveryOnce,
    description: m.emailAutomationsComposerDeliveryOnceDescription,
  },
  {
    value: "automated",
    label: m.emailAutomationsComposerDeliveryAutomated,
    description: m.emailAutomationsComposerDeliveryAutomatedDescription,
  },
];

const noAudience = "none";

/** A new campaign's delivery, chosen once while creating it. */
function DeliveryChoice({
  locale,
  onChange,
  value,
}: {
  readonly locale: Locale;
  readonly onChange: (delivery: CampaignDelivery) => void;
  readonly value: CampaignDelivery;
}) {
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="font-medium text-sm leading-none">
        {m.emailAutomationsComposerDeliveryLabel({}, { locale })}
      </legend>
      <div className="grid min-w-0 grid-cols-1 items-stretch gap-2 sm:grid-cols-2">
        {deliveryOptions.map((option) => (
          <ChoiceCard key={option.value} tone="plain">
            <input
              checked={value === option.value}
              className="mt-1 size-4 shrink-0 accent-[var(--brand-burned-orange)]"
              name="delivery"
              onChange={() => onChange(option.value)}
              type="radio"
              value={option.value}
            />
            <span className="flex min-w-0 flex-1 flex-col gap-1 text-sm [overflow-wrap:anywhere]">
              <span className="font-semibold">
                {option.label({}, { locale })}
              </span>
              <span className="text-navy-blue/60 text-xs leading-5">
                {option.description({}, { locale })}
              </span>
            </span>
          </ChoiceCard>
        ))}
      </div>
      <p className="text-navy-blue/55 text-xs">
        {m.emailAutomationsComposerDeliveryHint({}, { locale })}
      </p>
    </fieldset>
  );
}

function TitleField({
  control,
  locale,
}: {
  readonly control: CampaignComposerControl;
  readonly locale: Locale;
}) {
  return (
    <FormField
      control={control}
      name="title"
      render={({ field }) => (
        <FormItem>
          <FormLabel required>
            {m.emailCampaignsComposerTitleLabel({}, { locale })}
          </FormLabel>
          <FormControl>
            <Input
              placeholder={m.emailCampaignsComposerTitlePlaceholder(
                {},
                { locale }
              )}
              {...field}
            />
          </FormControl>
          <p className="text-navy-blue/55 text-xs">
            {m.emailCampaignsComposerTitleHint({}, { locale })}
          </p>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

function PurposeField({
  control,
  kept,
  locale,
}: {
  readonly control: CampaignComposerControl;
  /** The purpose of the email the text comes from, until it's rewritten. */
  readonly kept: CampaignPurpose | undefined;
  readonly locale: Locale;
}) {
  const keptHintId = useId();
  return (
    <FormField
      control={control}
      name="purpose"
      render={({ field }) => (
        <fieldset
          aria-describedby={kept && keptHintId}
          className="min-w-0 space-y-2"
          disabled={kept !== undefined}
        >
          <legend className="font-medium text-sm leading-none">
            {m.emailCampaignsComposerPurposeLabel({}, { locale })}
          </legend>
          <div className="grid min-w-0 grid-cols-1 items-stretch gap-2 sm:grid-cols-2">
            {purposeOptions.map((option) => (
              <ChoiceCard key={option.value} tone="plain">
                <input
                  checked={(kept ?? field.value) === option.value}
                  className="mt-1 size-4 shrink-0 accent-[var(--brand-burned-orange)]"
                  name={field.name}
                  onBlur={field.onBlur}
                  onChange={() => field.onChange(option.value)}
                  type="radio"
                  value={option.value}
                />
                <span className="flex min-w-0 flex-1 flex-col gap-1 text-sm [overflow-wrap:anywhere]">
                  <span className="font-semibold">
                    {option.label({}, { locale })}
                  </span>
                  <span className="text-navy-blue/60 text-xs leading-5">
                    {option.description({}, { locale })}
                  </span>
                </span>
              </ChoiceCard>
            ))}
          </div>
          {kept && (
            <p className="text-navy-blue/55 text-xs" id={keptHintId}>
              {m.emailCampaignsComposerPurposeKept({}, { locale })}
            </p>
          )}
        </fieldset>
      )}
    />
  );
}

function TemplateField({
  control,
  locale,
  template,
  templates,
}: {
  readonly control: CampaignComposerControl;
  readonly locale: Locale;
  /** The chosen template, if it's still offered. */
  readonly template: CampaignComposerTemplate | undefined;
  readonly templates: readonly CampaignComposerTemplate[];
}) {
  return (
    <FormField
      control={control}
      name="templateKey"
      render={({ field }) => (
        <FormItem>
          <FormLabel>
            {m.emailCampaignsComposerTemplateLabel({}, { locale })}
          </FormLabel>
          <div className="flex flex-wrap items-center gap-2">
            <Select onValueChange={field.onChange} value={field.value}>
              <FormControl>
                <SelectTrigger className="w-full min-w-0 sm:min-w-56 sm:flex-1">
                  <SelectValue />
                </SelectTrigger>
              </FormControl>
              <SelectContent>
                {templates.map((option) => (
                  <SelectItem key={option.key} value={option.key}>
                    {option.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {template && <CampaignTemplatePreview template={template} />}
          </div>
          {template && (
            <p className="text-navy-blue/55 text-xs">{template.description}</p>
          )}
        </FormItem>
      )}
    />
  );
}

/**
 * The chosen audience's summary, a hint to choose one, or that there are no
 * audiences yet.
 */
function AudienceHint({
  audience,
  audiences,
  locale,
}: {
  readonly audience: AudienceOption | undefined;
  readonly audiences: readonly AudienceOption[];
  readonly locale: Locale;
}) {
  return (
    <p className="text-navy-blue/55 text-xs">
      {audience && `${audience.summary}.`}
      {!audience &&
        audiences.length > 0 &&
        m.emailCampaignsComposerAudienceHint({}, { locale })}
      {audiences.length === 0 &&
        m.emailCampaignsComposerAudiencesEmpty({}, { locale })}
    </p>
  );
}

function AudienceField({
  audience,
  audiences,
  control,
  delivery,
  locale,
}: {
  /** The chosen audience, if it still exists. */
  readonly audience: AudienceOption | undefined;
  readonly audiences: readonly AudienceOption[];
  readonly control: CampaignComposerControl;
  readonly delivery: CampaignDelivery;
  readonly locale: Locale;
}) {
  return (
    <FormField
      control={control}
      name="audienceId"
      render={({ field }) => (
        <FormItem>
          <FormLabel>
            {{
              once: m.emailCampaignsComposerAudienceLabel,
              automated: m.emailAutomationsComposerAudienceLabel,
            }[delivery]({}, { locale })}
          </FormLabel>
          <Select
            onValueChange={(value) =>
              field.onChange(value === noAudience ? "" : value)
            }
            // An automated campaign always needs an audience,
            // so only a one-off draft can be left without one.
            value={field.value || (delivery === "once" ? noAudience : "")}
          >
            <FormControl>
              <SelectTrigger>
                <SelectValue
                  placeholder={m.emailAutomationsComposerAudiencePlaceholder(
                    {},
                    { locale }
                  )}
                />
              </SelectTrigger>
            </FormControl>
            <SelectContent>
              {delivery === "once" && (
                <SelectItem value={noAudience}>
                  {m.emailCampaignsComposerAudienceNone({}, { locale })}
                </SelectItem>
              )}
              {audiences.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  {option.title}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <AudienceHint
            audience={audience}
            audiences={audiences}
            locale={locale}
          />
        </FormItem>
      )}
    />
  );
}

function PublishedEmailField({
  control,
  locale,
  onOwnTextRestored,
  held,
  publishedEmails,
}: {
  /** While a save finishes, the email can't be changed. */
  readonly held: boolean;
  readonly control: CampaignComposerControl;
  readonly locale: Locale;
  /** The campaign goes back to its own text and purpose. */
  readonly onOwnTextRestored: () => void;
  readonly publishedEmails: readonly CampaignComposerPublishedEmail[];
}) {
  const purposeOf = (selected: string | undefined) =>
    publishedEmails.find(({ emailId }) => emailId === selected)?.purpose;
  return (
    <FormField
      control={control}
      name="emailId"
      render={({ field }) => (
        <FormItem>
          <FormLabel>
            {m.emailCampaignsComposerPublishedEmailLabel({}, { locale })}
          </FormLabel>
          <Select
            disabled={held}
            onValueChange={(value) => {
              if (value === "inline") {
                field.onChange("");
                onOwnTextRestored();
                return;
              }
              field.onChange(EmailId.make(value));
            }}
            value={field.value || "inline"}
          >
            <FormControl>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
            </FormControl>
            <SelectContent>
              <SelectItem value="inline">
                {m.emailCampaignsComposerInlineEmail({}, { locale })}
              </SelectItem>
              {field.value &&
                !publishedEmails.some(
                  ({ emailId }) => emailId === field.value
                ) && (
                  <SelectItem disabled value={field.value}>
                    {m.emailCampaignsComposerPublishedEmailInvalid(
                      {},
                      { locale }
                    )}
                  </SelectItem>
                )}
              {publishedEmails.map(({ emailId, purpose, title }) => (
                <SelectItem key={emailId} value={emailId}>
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate">{title}</span>
                    <CampaignPurposeBadge locale={locale} purpose={purpose} />
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {field.value && (
            <p className="text-navy-blue/55 text-xs">
              {{
                marketing: m.emailCampaignsComposerPublishedEmailConsent,
                operational:
                  m.emailCampaignsComposerPurposeOperationalDescription,
              }[purposeOf(field.value) ?? "marketing"]({}, { locale })}
            </p>
          )}
        </FormItem>
      )}
    />
  );
}

/**
 * The campaign section's fields: a new campaign's delivery, then title,
 * purpose, template, and audience.
 */
export function CampaignSettingsFields({
  audience,
  audiences,
  control,
  delivery,
  isNew,
  keptPurpose,
  linkedEmailId,
  locale,
  onDeliveryChange,
  onOwnTextRestored,
  template,
  publishedEmailHeld,
  publishedEmails,
  purposeMismatch = false,
  templates,
  triggerMismatch = false,
}: {
  readonly audience: AudienceOption | undefined;
  readonly audiences: readonly AudienceOption[];
  readonly control: CampaignComposerControl;
  readonly delivery: CampaignDelivery;
  /** Whether the composer creates a new campaign, whose delivery it picks. */
  readonly isNew: boolean;
  /** The purpose of the email the text comes from, until it's rewritten. */
  readonly keptPurpose: CampaignPurpose | undefined;
  readonly linkedEmailId?: string | undefined;
  readonly locale: Locale;
  readonly onDeliveryChange: (delivery: CampaignDelivery) => void;
  /** The campaign goes back to its own text and purpose. */
  readonly onOwnTextRestored: () => void;
  readonly template: CampaignComposerTemplate | undefined;
  /** While a save finishes, the email can't be changed. */
  readonly publishedEmailHeld: boolean;
  readonly publishedEmails: readonly CampaignComposerPublishedEmail[];
  readonly templates: readonly CampaignComposerTemplate[];
  /** The linked email's purpose isn't the campaign's, so saving is refused. */
  readonly purposeMismatch?: boolean;
  readonly triggerMismatch?: boolean;
}) {
  return (
    <div className="space-y-5">
      {isNew && (
        <DeliveryChoice
          locale={locale}
          onChange={onDeliveryChange}
          value={delivery}
        />
      )}
      <TitleField control={control} locale={locale} />
      {(publishedEmails.length > 0 || linkedEmailId) && (
        <PublishedEmailField
          control={control}
          held={publishedEmailHeld}
          locale={locale}
          onOwnTextRestored={onOwnTextRestored}
          publishedEmails={publishedEmails}
        />
      )}
      {purposeMismatch && (
        <p
          className="rounded-lg border border-burned-orange/25 bg-burned-orange/5 px-3 py-2 text-burned-orange-ink text-xs"
          role="alert"
        >
          {m.emailCampaignsComposerPublishedEmailPurposeMismatch(
            {},
            { locale }
          )}
        </p>
      )}
      {triggerMismatch && (
        <p
          className="rounded-lg border border-burned-orange/25 bg-burned-orange/5 px-3 py-2 text-burned-orange-ink text-xs"
          role="alert"
        >
          {m.emailCampaignsComposerPublishedEmailTriggerMismatch(
            {},
            { locale }
          )}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {linkedEmailId && (
          <AdministrationLink
            className={textLink({ className: "font-medium text-sm" })}
            href={administrationHref(
              "/[locale]/admin/email-campaigns/library/[emailId]",
              { emailId: linkedEmailId }
            )}
          >
            {m.emailCampaignsComposerEditPublishedEmail({}, { locale })}
          </AdministrationLink>
        )}
        <AdministrationLink
          className={textLink({ className: "text-sm" })}
          href={administrationHref("/[locale]/admin/email-campaigns/library")}
        >
          {m.emailsLibraryHeading({}, { locale })}
        </AdministrationLink>
      </div>
      {!linkedEmailId && (
        <>
          <PurposeField control={control} kept={keptPurpose} locale={locale} />
          <TemplateField
            control={control}
            locale={locale}
            template={template}
            templates={templates}
          />
        </>
      )}
      <AudienceField
        audience={audience}
        audiences={audiences}
        control={control}
        delivery={delivery}
        locale={locale}
      />
    </div>
  );
}
