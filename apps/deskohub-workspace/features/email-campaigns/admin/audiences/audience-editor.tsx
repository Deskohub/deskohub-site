"use client";

import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import { Archive, ArchiveRestore, Trash2, Users } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { get, useForm, useFormState, useWatch } from "react-hook-form";
import { AdministrationLink as Link } from "@/features/administration/admin-link";
import {
  administrationHref,
  localizeAdministrationHref,
} from "@/features/administration/administration-href";
import {
  AdministrationPage,
  AdministrationPageHeader,
} from "@/features/administration/components";
import { ConfirmDialog } from "@/features/administration/confirm-dialog";
import { m } from "@/features/administration/i18n";
import { AdministrationAlert } from "@/features/administration/notice";
import { useAdminUnsavedChanges } from "@/features/administration/use-admin-unsaved-changes";
import type { Locale } from "@/features/i18n";
import { PageForm } from "@/shared/components/page-form";
import { Button } from "@/shared/components/ui/button";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/shared/components/ui/form";
import { Input } from "@/shared/components/ui/input";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import {
  type AudienceFilter,
  audienceSingleLocale,
} from "../../audience-filter";
import type { CampaignAudienceId } from "../../campaign-identifiers";
import {
  type AudienceValueLookups,
  describeAudienceFilter,
} from "../audience-filter-summary";
import { useCampaignOperation } from "../use-campaign-operation";
import {
  type AudienceFormValues,
  createAudienceFormSchema,
} from "./audience-contracts";
import {
  audienceArchiveFailureCopy,
  audienceCountFailureCopy,
  audienceDeleteFailureCopy,
  audienceSaveFailureCopy,
  audienceUnarchiveFailureCopy,
} from "./audience-failure-copy";
import { AudienceFilterBuilder } from "./audience-filter-builder";
import { asRootGroup } from "./audience-filter-editing";
import { AudienceStatusBadge, audienceHref } from "./audience-list";
import type { AudienceEditorData } from "./audience-page-data.server";

const audienceListHref = administrationHref("/[locale]/admin/email-audiences");

/** Which content an audience of one locale's speakers needs. */
const singleLocaleNotes = {
  "cs-CZ": m.emailCampaignsAudienceEditorSingleLocaleCzech,
  "en-US": m.emailCampaignsAudienceEditorSingleLocaleEnglish,
  "de-DE": m.emailCampaignsAudienceEditorSingleLocaleGerman,
  "uk-UA": m.emailCampaignsAudienceEditorSingleLocaleUkrainian,
  "sk-SK": m.emailCampaignsAudienceEditorSingleLocaleSlovak,
  "vi-VN": m.emailCampaignsAudienceEditorSingleLocaleVietnamese,
  "hi-IN": m.emailCampaignsAudienceEditorSingleLocaleHindi,
} as const satisfies Record<Locale, (...args: never) => string>;

type Feedback = {
  readonly kind: "success" | "error";
  readonly message: string;
};

export function AudienceEditorPage({
  audience,
  lookups = {},
}: {
  /** Omitted when creating a new audience. */
  readonly audience?: AudienceEditorData;
  readonly lookups?: AudienceValueLookups;
}) {
  const locale = useRouteLocale();
  const [deleted, setDeleted] = useState(false);
  return (
    <AdministrationPage>
      <AdministrationPageHeader
        eyebrow={m.emailCampaignsAudienceEditorEyebrow({}, { locale })}
        title={
          audience?.title ??
          m.emailCampaignsAudienceEditorNewTitle({}, { locale })
        }
        description={m.emailCampaignsAudienceEditorDescription({}, { locale })}
        actions={
          audience ? (
            <div className="flex flex-wrap items-center gap-2">
              <AudienceStatusBadge archived={audience.archived} />
              {audience.archived ? (
                <UnarchiveAudienceControl audienceId={audience.id} />
              ) : (
                <ArchiveAudienceControl audienceId={audience.id} />
              )}
              <DeleteAudienceControl
                audienceId={audience.id}
                onDeleted={() => setDeleted(true)}
              />
            </div>
          ) : null
        }
      />
      {audience?.archived ? (
        <AdministrationAlert status="warning" className="mb-5">
          {m.emailCampaignsAudienceEditorArchivedNotice({}, { locale })}
        </AdministrationAlert>
      ) : null}
      <AudienceForm audience={audience} deleted={deleted} lookups={lookups} />
    </AdministrationPage>
  );
}

/** The form's starting values: the audience's, or a blank one with no filters. */
const audienceFormDefaults = (audience: AudienceEditorData | undefined) =>
  ({
    title: audience?.title ?? "",
    filter: asRootGroup(
      audience?.filter ?? { _tag: "Group", operator: "and", filters: [] }
    ),
  }) satisfies AudienceFormValues;

function AudienceForm({
  audience,
  deleted,
  lookups,
}: {
  readonly audience: AudienceEditorData | undefined;
  readonly deleted: boolean;
  readonly lookups: AudienceValueLookups;
}) {
  const router = useRouter();
  const locale = useRouteLocale();
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [created, setCreated] = useState(false);
  const form = useForm({
    defaultValues: audienceFormDefaults(audience),
    mode: "onSubmit",
    reValidateMode: "onChange",
    resolver: effectSchemaResolver(createAudienceFormSchema(locale)),
  });
  const formRef = useRef<HTMLFormElement>(null);
  const filter = useWatch({ control: form.control, name: "filter" });
  const { isDirty } = useFormState({ control: form.control });
  useAdminUnsavedChanges({
    dirty: isDirty,
    enabled: !created && !deleted,
    formRef,
    onDiscard: () => {
      form.reset();
      setFeedback(null);
    },
  });

  const showSaveFailure = (message: string) =>
    setFeedback({ kind: "error", message });
  const create = useCampaignOperation("createCampaignAudience", {
    failureCopy: audienceSaveFailureCopy,
    onSuccess: (createdAudience, { audience: submitted }) => {
      setCreated(true);
      form.reset({
        title: submitted.title,
        filter: submitted.filter,
      });
      router.push(
        localizeAdministrationHref(audienceHref(createdAudience.id), locale)
      );
    },
    onFailure: showSaveFailure,
  });
  const update = useCampaignOperation("updateCampaignAudience", {
    failureCopy: audienceSaveFailureCopy,
    onSuccess: (_updated, { title, filter }) => {
      // Rebase defaults onto the submitted snapshot while retaining live edits
      // typed while the save was in flight so newer changes stay unsaved.
      form.reset({ title, filter }, { keepValues: true });
      setFeedback({
        kind: "success",
        message: m.emailCampaignsAudienceEditorSaved({}, { locale }),
      });
      router.refresh();
    },
    onFailure: showSaveFailure,
  });
  const creationLocked = !audience && (create.isExecuting || created);
  const isExecuting = create.isExecuting || update.isExecuting;

  const submitLabel = audience
    ? m.emailCampaignsAudienceEditorSave({}, { locale })
    : m.emailCampaignsAudienceEditorCreate({}, { locale });
  const errorAt = (path: string): string | undefined =>
    get(form.formState.errors, path)?.message;

  return (
    <Form {...form}>
      <PageForm
        waitsUntilReady
        ref={formRef}
        noValidate
        className="space-y-6"
        // Creating navigates to the new audience's page, which would drop
        // edits made meanwhile, so the form waits through navigation.
        inert={creationLocked}
        onSubmit={form.handleSubmit((values) => {
          if (creationLocked) return;
          setFeedback(null);
          if (audience) update.execute({ audienceId: audience.id, ...values });
          else {
            create.execute({
              requestId: crypto.randomUUID(),
              audience: values,
            });
          }
        })}
      >
        <section className="rounded-xl border border-navy-blue/10 bg-white p-5">
          <FormField
            control={form.control}
            name="title"
            render={({ field }) => (
              <FormItem>
                <FormLabel>
                  {m.emailCampaignsAudienceEditorTitleLabel({}, { locale })}
                </FormLabel>
                <FormControl>
                  <Input
                    {...field}
                    disabled={creationLocked}
                    onChange={(event) => {
                      if (!creationLocked) field.onChange(event);
                    }}
                    placeholder={m.emailCampaignsAudienceEditorTitlePlaceholder(
                      {},
                      { locale }
                    )}
                    className="max-w-xl"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </section>

        <section className="space-y-4 rounded-xl border border-navy-blue/10 bg-white p-5">
          <div>
            <h2 className="font-semibold text-lg">
              {m.emailCampaignsAudienceEditorReachHeading({}, { locale })}
            </h2>
            <p className="mt-1 text-navy-blue/62 text-sm">
              {m.emailCampaignsAudienceEditorReachDescription({}, { locale })}
            </p>
          </div>
          <FormField
            control={form.control}
            name="filter"
            render={({ field }) => (
              <AudienceFilterBuilder
                value={asRootGroup(field.value)}
                onChange={(next) => {
                  if (!creationLocked) field.onChange(next);
                }}
                path="filter"
                errorAt={errorAt}
                lookups={lookups}
              />
            )}
          />
          <AudienceFilterSummary
            filter={filter}
            lookups={lookups}
            onValidateFilter={() => form.trigger("filter")}
          />
        </section>

        <AudienceFormFeedback feedback={feedback} />

        <div className="flex flex-wrap items-center justify-end gap-3 border-navy-blue/10 border-t pt-5">
          <Button asChild variant="ghost" wrap>
            <Link href={audienceListHref}>
              {m.emailCampaignsAudienceEditorCancel({}, { locale })}
            </Link>
          </Button>
          <Button
            type="submit"
            wrap
            disabled={isExecuting || (audience !== undefined && !isDirty)}
          >
            {isExecuting
              ? m.emailCampaignsAudienceEditorSaving({}, { locale })
              : submitLabel}
          </Button>
        </div>
      </PageForm>
    </Form>
  );
}

type CountResult = {
  readonly filterKey: string;
  readonly totalRecipients: number;
  readonly marketingRecipients: number;
};

/** What the filter reaches, an on-demand count without listing people, and which content a one-locale audience needs. */
function AudienceFilterSummary({
  filter,
  lookups,
  onValidateFilter,
}: {
  readonly filter: AudienceFilter;
  readonly lookups: AudienceValueLookups;
  readonly onValidateFilter: () => Promise<boolean>;
}) {
  const locale = useRouteLocale();
  const singleLocale = audienceSingleLocale(filter);
  const currentFilterKey = JSON.stringify(filter);
  const [countResult, setCountResult] = useState<CountResult | null>(null);
  const [countError, setCountError] = useState<string | null>(null);
  const count = useCampaignOperation("countCampaignAudienceRecipients", {
    failureCopy: audienceCountFailureCopy,
    onSuccess: (output, input) => {
      setCountError(null);
      setCountResult({
        filterKey: JSON.stringify(input.filter),
        totalRecipients: output.totalRecipients,
        marketingRecipients: output.marketingRecipients,
      });
    },
    onFailure: (message) => {
      setCountResult(null);
      setCountError(message);
    },
  });

  const handleCount = async () => {
    setCountError(null);
    const valid = await onValidateFilter();
    if (!valid) return;
    count.execute({ filter });
  };

  const countIsStale =
    countResult !== null && countResult.filterKey !== currentFilterKey;

  return (
    <div className="space-y-3 rounded-lg bg-navy-blue/[0.04] px-4 py-3">
      <div>
        <p className="font-semibold text-eyebrow text-navy-blue/55 uppercase tracking-eyebrow">
          {m.emailCampaignsAudienceEditorSummaryHeading({}, { locale })}
        </p>
        <p className="mt-1 text-sm leading-6">
          {m.emailCampaignsAudienceEditorSummary(
            {
              summary: describeAudienceFilter(filter, locale, lookups),
            },
            { locale }
          )}
        </p>
        {singleLocale ? (
          <p className="mt-1 text-navy-blue/62 text-sm">
            {singleLocaleNotes[singleLocale]({}, { locale })}
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-3 border-navy-blue/10 border-t pt-3">
        <Button
          disabled={count.isExecuting}
          onClick={() => void handleCount()}
          size="sm"
          type="button"
          variant="secondary"
          wrap
        >
          <Users aria-hidden className="size-4 shrink-0" />
          {count.isExecuting
            ? m.emailCampaignsAudienceEditorCounting({}, { locale })
            : m.emailCampaignsAudienceEditorCountButton({}, { locale })}
        </Button>
        <div aria-live="polite" className="min-w-0 text-sm">
          {countResult !== null && (
            <p className="font-medium text-navy-blue" role="status">
              {m.emailCampaignsAudienceEditorCountResult(
                {
                  total: countResult.totalRecipients,
                  marketing: countResult.marketingRecipients,
                },
                { locale }
              )}
            </p>
          )}
          {countIsStale && (
            <p className="text-navy-blue/60 text-xs">
              {m.emailCampaignsAudienceEditorCountStale({}, { locale })}
            </p>
          )}
        </div>
        <div role="alert" className="w-full empty:hidden">
          {countError && (
            <p className="font-medium text-burned-orange-ink text-sm">
              {countError}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/** The last save's outcome: an alert for a failure, a status for success. */
function AudienceFormFeedback({
  feedback,
}: {
  readonly feedback: Feedback | null;
}) {
  return feedback ? (
    <AdministrationAlert
      className="font-semibold"
      role={feedback.kind === "error" ? "alert" : "status"}
      status={feedback.kind}
    >
      {feedback.message}
    </AdministrationAlert>
  ) : null;
}

function ArchiveAudienceControl({
  audienceId,
}: {
  readonly audienceId: CampaignAudienceId;
}) {
  const router = useRouter();
  const locale = useRouteLocale();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { execute, isExecuting } = useCampaignOperation(
    "archiveCampaignAudience",
    {
      failureCopy: audienceArchiveFailureCopy,
      onSuccess: () => {
        setOpen(false);
        router.refresh();
      },
      onFailure: setError,
    }
  );

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setError(null);
      }}
      trigger={
        <Button type="button" variant="secondary" size="sm">
          <Archive className="size-4" aria-hidden />
          {m.emailCampaignsAudienceArchive({}, { locale })}
        </Button>
      }
      title={m.emailCampaignsAudienceArchiveTitle({}, { locale })}
      description={m.emailCampaignsAudienceArchiveDescription({}, { locale })}
      confirmLabel={
        isExecuting
          ? m.emailCampaignsAudienceArchiving({}, { locale })
          : m.emailCampaignsAudienceArchiveConfirm({}, { locale })
      }
      pending={isExecuting}
      error={error}
      onConfirm={() => execute({ audienceId })}
    />
  );
}

function UnarchiveAudienceControl({
  audienceId,
}: {
  readonly audienceId: CampaignAudienceId;
}) {
  const router = useRouter();
  const locale = useRouteLocale();
  const [error, setError] = useState<string | null>(null);
  const { execute, isExecuting } = useCampaignOperation(
    "unarchiveCampaignAudience",
    {
      failureCopy: audienceUnarchiveFailureCopy,
      onSuccess: () => router.refresh(),
      onFailure: setError,
    }
  );

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={isExecuting}
        onClick={() => {
          setError(null);
          execute({ audienceId });
        }}
      >
        <ArchiveRestore className="size-4" aria-hidden />
        {isExecuting
          ? m.emailCampaignsAudienceUnarchiving({}, { locale })
          : m.emailCampaignsAudienceUnarchive({}, { locale })}
      </Button>
      <span
        role="alert"
        className="basis-full text-burned-orange-ink text-sm empty:hidden"
      >
        {error}
      </span>
    </>
  );
}

function DeleteAudienceControl({
  audienceId,
  onDeleted,
}: {
  readonly audienceId: CampaignAudienceId;
  readonly onDeleted: () => void;
}) {
  const router = useRouter();
  const locale = useRouteLocale();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { execute, isExecuting } = useCampaignOperation(
    "deleteCampaignAudience",
    {
      failureCopy: audienceDeleteFailureCopy,
      onSuccess: () => {
        onDeleted();
        router.push(localizeAdministrationHref(audienceListHref, locale));
      },
      onFailure: setError,
    }
  );

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setError(null);
      }}
      trigger={
        <Button type="button" variant="ghost" size="sm" wrap>
          <Trash2 className="size-4 shrink-0" aria-hidden />
          {m.emailCampaignsAudienceDelete({}, { locale })}
        </Button>
      }
      title={m.emailCampaignsAudienceDeleteTitle({}, { locale })}
      description={m.emailCampaignsAudienceDeleteDescription({}, { locale })}
      confirmLabel={
        isExecuting
          ? m.emailCampaignsAudienceDeleting({}, { locale })
          : m.emailCampaignsAudienceDeleteConfirm({}, { locale })
      }
      pending={isExecuting}
      error={error}
      onConfirm={() => execute({ audienceId })}
    />
  );
}
