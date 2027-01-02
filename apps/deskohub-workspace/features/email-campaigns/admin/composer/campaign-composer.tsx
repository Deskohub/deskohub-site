"use client";

import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import type {
  AutomationTriggerKind,
  EmailId,
  EmailTriggerEvent,
} from "@deskohub/workspace-admin-api";
import { useRef, useState } from "react";
import { useForm, useFormState, useWatch } from "react-hook-form";
import { m } from "@/features/administration/i18n";
import { useAdminUnsavedChanges } from "@/features/administration/use-admin-unsaved-changes";
import type { Locale } from "@/features/i18n";
import { Form } from "@/shared/components/ui/form";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import type {
  CampaignPurpose,
  CampaignTemplateKey,
} from "../../body/campaign-content";
import type { CampaignId } from "../../campaign-identifiers";
import type { CampaignDelivery } from "../../campaign-states";
import { campaignFallbackLocale } from "../../recipient-locale";
import type { AudienceOption } from "../audiences/audience-page-data.server";
import {
  CampaignContentTabs,
  contentLocaleView,
} from "./campaign-composer-content";
import {
  type CampaignComposerFields,
  createCampaignComposerFields,
} from "./campaign-composer-fields";
import type { CampaignComposerForm } from "./campaign-composer-form";
import { CampaignSettingsFields } from "./campaign-composer-settings";
import {
  AutomatedEmailBar,
  ComposerPageHeader,
  ComposerSaveButton,
  ComposerSaveState,
} from "./campaign-composer-toolbar";
import { CampaignEmailPreview } from "./campaign-email-preview";
import { useCampaignComposerSave } from "./use-campaign-composer-save";
import { useCampaignOwnText } from "./use-campaign-own-text";

export type CampaignComposerTemplate = {
  readonly key: CampaignTemplateKey;
  readonly name: string;
  readonly description: string;
  /** The template rendered with sample content. */
  readonly previewHtml: string;
};

export type CampaignComposerPublishedEmail = {
  readonly emailId: EmailId;
  readonly title: string;
  readonly purpose: CampaignPurpose;
  readonly locales: readonly Locale[];
  readonly compatibleWithOnce?: boolean;
  readonly compatibleWithAutomated?: boolean;
  readonly requiredTriggers?: readonly EmailTriggerEvent[];
};

/**
 * The saved campaign the composer edits, absent while creating one: a one-off
 * Draft, or an automated campaign's email and audience.
 */
export type CampaignComposerCampaign = {
  readonly id: CampaignId;
  /** Locales the saved content covers, which a test send renders. */
  readonly contentLocales: readonly Locale[];
  readonly delivery: CampaignDelivery;
  /** An archived automated campaign can no longer change. */
  readonly readOnly: boolean;
  /** Saved automation trigger kind, when editing an automated campaign. */
  readonly automationTriggerKind?: AutomationTriggerKind | null;
};

export function CampaignComposer({
  adminInbox,
  allowSending = true,
  audiences,
  campaign,
  initialFields,
  publishedEmails = [],
  templates,
}: {
  readonly adminInbox: string | null;
  /** Show sending controls and guidance about publishing an automated email. */
  readonly allowSending?: boolean;
  readonly audiences: readonly AudienceOption[];
  readonly campaign: CampaignComposerCampaign | undefined;
  readonly initialFields: CampaignComposerFields;
  readonly publishedEmails?: readonly CampaignComposerPublishedEmail[];
  readonly templates: readonly CampaignComposerTemplate[];
}) {
  const routeLocale = useRouteLocale();
  const form: CampaignComposerForm = useForm({
    resolver: effectSchemaResolver(createCampaignComposerFields(routeLocale)),
    defaultValues: initialFields,
  });
  const [title, chosenPurpose, templateKey, audienceId, localeFields, emailId] =
    useWatch({
      control: form.control,
      name: [
        "title",
        "purpose",
        "templateKey",
        "audienceId",
        "locales",
        "emailId",
      ],
    });
  const [selectedLocale, setSelectedLocale] = useState<Locale>(
    campaignFallbackLocale
  );
  /** Chosen while creating; a saved campaign's delivery never changes. */
  const [newDelivery, setNewDelivery] = useState<CampaignDelivery>("once");
  const delivery = campaign?.delivery ?? newDelivery;
  const linkedEmailId = emailId || undefined;
  const automationTriggerKind = campaign?.automationTriggerKind ?? null;
  const selectablePublishedEmails = publishedEmails.filter((option) => {
    if (option.emailId === linkedEmailId) return true;
    if (delivery === "once") return option.compatibleWithOnce !== false;
    if (option.compatibleWithAutomated === false) return false;
    if (
      automationTriggerKind &&
      option.requiredTriggers &&
      option.requiredTriggers.length > 0
    ) {
      return option.requiredTriggers.every(
        (trigger) => trigger === automationTriggerKind
      );
    }
    return true;
  });
  const publishedEmail = selectablePublishedEmails.find(
    (option) => option.emailId === linkedEmailId
  );
  const triggerMismatch = Boolean(
    delivery === "automated" &&
      automationTriggerKind &&
      publishedEmail?.requiredTriggers?.some(
        (trigger) => trigger !== automationTriggerKind
      )
  );

  const audience = audiences.find((option) => option.id === audienceId);
  const template = templates.find((option) => option.key === templateKey);
  const localeView = contentLocaleView(audience, selectedLocale, localeFields);
  const { editable, shown: locale } = localeView;
  const ownText = useCampaignOwnText({
    editable,
    form,
    publishedEmails,
    saved: initialFields,
  });
  const purpose = ownText.purposeOf({
    emailId,
    locales: localeFields,
    purpose: chosenPurpose,
  });
  // A saved campaign keeps its purpose while it keeps its email, so an email
  // republished with another one has to be unlinked before it's used again.
  const purposeMismatch =
    publishedEmail !== undefined && publishedEmail.purpose !== purpose;
  const publishedLocales = publishedEmail?.locales ?? [];
  const previewLocale =
    (publishedLocales.includes(selectedLocale)
      ? selectedLocale
      : publishedLocales[0]) ?? locale;

  const [exited, setExited] = useState(false);
  const { created, creating, refreshing, save, saveError, saving } =
    useCampaignComposerSave({
      audience,
      campaign,
      delivery,
      editable,
      form,
      initialFields,
      onSaved: ownText.onSaved,
      purposeOf: ownText.purposeOf,
      routeLocale,
    });
  const formRef = useRef<HTMLFormElement>(null);
  const { isDirty: unsavedChanges } = useFormState({ control: form.control });
  useAdminUnsavedChanges({
    dirty: unsavedChanges,
    enabled: !campaign?.readOnly && !created && !exited,
    formRef,
    onDiscard: () => form.reset(),
  });

  const saveState = (
    <ComposerSaveState
      campaign={campaign}
      locale={routeLocale}
      unsavedChanges={unsavedChanges}
    />
  );
  const saveButton = (
    <ComposerSaveButton
      campaign={campaign}
      created={created}
      locale={routeLocale}
      saving={saving}
      unsavedChanges={unsavedChanges}
    />
  );

  return (
    <Form {...form}>
      {campaign?.delivery === "automated" ? (
        <AutomatedEmailBar
          allowPublishing={allowSending}
          locale={routeLocale}
          readOnly={campaign.readOnly}
        >
          {saveState}
          {saveButton}
        </AutomatedEmailBar>
      ) : (
        <ComposerPageHeader
          adminInbox={adminInbox}
          allowSending={allowSending}
          campaign={campaign}
          delivery={delivery}
          locale={routeLocale}
          onDeleted={() => setExited(true)}
          onSent={() => setExited(true)}
          saveButton={saveButton}
          saveState={saveState}
          title={title}
          unsavedChanges={unsavedChanges}
        />
      )}
      <p
        className="mb-5 rounded-lg border border-burned-orange/25 bg-burned-orange/5 px-4 py-3 text-burned-orange-ink text-sm empty:hidden"
        role="alert"
      >
        {saveError}
      </p>
      <div className="@container">
        <div className="grid items-start gap-6 @5xl:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
          <form
            ref={formRef}
            className="min-w-0 space-y-6"
            id="campaign-composer"
            // Creating opens the new campaign's page, which would drop edits
            // made meanwhile, so the form waits for it.
            inert={campaign?.readOnly || creating || created}
            noValidate
            onSubmit={save}
          >
            <ComposerSection
              title={m.emailCampaignsComposerCampaignSection(
                {},
                { locale: routeLocale }
              )}
            >
              <CampaignSettingsFields
                audience={audience}
                audiences={audiences}
                control={form.control}
                delivery={delivery}
                isNew={!campaign}
                locale={routeLocale}
                linkedEmailId={linkedEmailId}
                onDeliveryChange={setNewDelivery}
                keptPurpose={ownText.keptPurpose(localeFields)}
                onOwnTextRestored={ownText.restore}
                template={template}
                // The campaign's own text is unknown until the page shows
                // what was saved.
                publishedEmailHeld={saving || refreshing}
                publishedEmails={selectablePublishedEmails}
                purposeMismatch={purposeMismatch}
                templates={templates}
                triggerMismatch={triggerMismatch}
              />
            </ComposerSection>
            {!linkedEmailId && (
              <ComposerSection
                title={m.emailCampaignsComposerContentSection(
                  {},
                  { locale: routeLocale }
                )}
              >
                <CampaignContentTabs
                  audience={audience}
                  control={form.control}
                  localeFields={localeFields}
                  onLocaleChange={setSelectedLocale}
                  purpose={purpose}
                  routeLocale={routeLocale}
                  view={localeView}
                />
              </ComposerSection>
            )}
          </form>
          {/* At the bottom of the page the grid pushes the sticky preview up;
              fitting it between its offset (8rem) and the page's bottom
              padding (2.25rem) keeps its header clear of the toolbar. */}
          <aside className="min-w-0 @5xl:sticky @5xl:top-32 @5xl:h-[calc(100dvh-10.25rem)]">
            <CampaignEmailPreview
              fields={localeFields[locale]}
              linkedEmailId={publishedEmail?.emailId}
              locale={previewLocale}
              locales={linkedEmailId ? publishedLocales : editable}
              onLocaleChange={setSelectedLocale}
              purpose={purpose}
              templateKey={templateKey}
              unavailablePublication={Boolean(linkedEmailId && !publishedEmail)}
            />
          </aside>
        </div>
      </div>
    </Form>
  );
}

function ComposerSection({
  children,
  title,
}: {
  readonly children: React.ReactNode;
  readonly title: string;
}) {
  return (
    <section className="rounded-xl border border-navy-blue/10 bg-white p-5">
      <h2 className="mb-4 font-semibold text-navy-blue/65 text-xs uppercase tracking-[0.1em]">
        {title}
      </h2>
      {children}
    </section>
  );
}
