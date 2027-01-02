"use client";

import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import {
  administrationInputParseOptions,
  EmailDraft,
  type EmailId,
} from "@deskohub/workspace-admin-api";
import { useRouter } from "next/navigation";
import { type BaseSyntheticEvent, useId, useRef, useState } from "react";
import { FormProvider, useForm, useFormState } from "react-hook-form";
import { m } from "@/features/administration/i18n";
import { useAdminUnsavedChanges } from "@/features/administration/use-admin-unsaved-changes";
import { locales } from "@/features/i18n";
import { getLocalizedPagePath } from "@/features/i18n/routing";
import { useClientReady } from "@/shared/browser/use-client-ready";
import { PageForm } from "@/shared/components/page-form";
import { Button } from "@/shared/components/ui/button";
import { Input } from "@/shared/components/ui/input";
import { Label } from "@/shared/components/ui/label";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import type { EmailDraftFormValues } from "../editor/email-draft-form";
import { EmailEditor } from "../editor/email-editor";
import type { EmailEditorDiscount } from "../editor/email-values-section";
import { previewEmailDraft } from "../editor/preview-actions";
import {
  createReusableEmail,
  writeReusableEmail,
} from "./email-library-actions";

export function CreateReusableEmailForm() {
  const isReady = useClientReady();
  const locale = useRouteLocale();
  const titleId = useId();
  const router = useRouter();
  const form = useForm({ defaultValues: { title: "" } });
  const formRef = useRef<HTMLFormElement>(null);
  const { isDirty } = useFormState({ control: form.control });
  const [created, setCreated] = useState(false);
  const [error, setError] = useState<string>();
  useAdminUnsavedChanges({
    dirty: isDirty,
    enabled: !created,
    formRef,
    onDiscard: () => {
      form.reset();
      setError(undefined);
    },
  });
  const create = useWorkspaceAction(createReusableEmail, {
    onSuccess: ({ data }) => {
      if (data) {
        setCreated(true);
        form.reset(form.getValues());
        router.push(
          getLocalizedPagePath(
            locale,
            "/[locale]/admin/email-campaigns/library/[emailId]",
            { emailId: data.emailId }
          )
        );
      }
    },
    onError: ({ error }) =>
      setError(
        error.serverError ?? m.emailsActionFailedUnexpectedly({}, { locale })
      ),
  });
  const creationLocked = create.isExecuting || created;
  return (
    <PageForm
      form={form}
      ref={formRef}
      className="flex max-w-lg flex-wrap items-end gap-3"
      inert={creationLocked}
      onSubmit={form.handleSubmit(({ title }) => {
        if (creationLocked) return;
        setError(undefined);
        const trimmed = title.trim();
        if (trimmed) create.execute({ title: trimmed });
        else setError(m.emailsLibraryTitleRequired({}, { locale }));
      })}
    >
      <div className="min-w-48 flex-1 space-y-2">
        <Label htmlFor={titleId}>{m.emailsLibraryTitle({}, { locale })}</Label>
        <Input
          id={titleId}
          required
          disabled={creationLocked}
          {...form.register("title")}
        />
      </div>
      <Button type="submit" disabled={!isReady || creationLocked}>
        {m.emailsLibraryCreate({}, { locale })}
      </Button>
      <p
        className="w-full text-burned-orange-ink text-sm empty:hidden"
        role="alert"
      >
        {error}
      </p>
    </PageForm>
  );
}

export function ReusableEmailForm({
  draft,
  emailId,
  discounts,
  imageCloudName,
  publishedImageSources,
  publishedVersion,
}: {
  readonly draft: EmailDraftFormValues;
  readonly emailId: EmailId;
  readonly discounts: readonly EmailEditorDiscount[];
  readonly imageCloudName: string | undefined;
  readonly publishedImageSources: readonly string[];
  readonly publishedVersion: number | null;
}) {
  const locale = useRouteLocale();
  const router = useRouter();
  const form = useForm<EmailDraftFormValues, unknown, EmailDraft>({
    defaultValues: draft,
    resolver: effectSchemaResolver(EmailDraft, administrationInputParseOptions),
  });
  const formRef = useRef<HTMLFormElement>(null);
  const { isDirty } = useFormState({ control: form.control });
  const submittedDraft = useRef<EmailDraftFormValues>(draft);
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  useAdminUnsavedChanges({
    dirty: isDirty,
    formRef,
    onDiscard: () => {
      form.reset();
      setNotice(undefined);
      setError(undefined);
    },
  });
  const save = useWorkspaceAction(writeReusableEmail, {
    onSuccess: ({ data }) => {
      if (!data) return;
      form.reset(submittedDraft.current, { keepValues: true });
      setNotice(
        data.publishedVersion === null
          ? m.emailsLibraryDraftSaved({}, { locale })
          : m.emailsLibraryPublishedVersion(
              { version: data.publishedVersion },
              { locale }
            )
      );
      if (data.publishedVersion !== null) router.refresh();
    },
    onError: ({ error }) =>
      setError(
        error.serverError ?? m.emailsActionFailedUnexpectedly({}, { locale })
      ),
  });
  const write = (publish: boolean, event?: BaseSyntheticEvent) => {
    void form.handleSubmit(
      (resolved) => {
        setNotice(undefined);
        setError(undefined);
        submittedDraft.current = form.getValues();
        save.execute({ emailId, draft: resolved, publish });
      },
      () => setError(m.emailsLibraryPublicationInvalid({}, { locale }))
    )(event);
  };
  return (
    <FormProvider {...form}>
      <PageForm
        waitsUntilReady
        ref={formRef}
        className="space-y-6"
        noValidate
        onSubmit={(event) => write(false, event)}
      >
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={save.isExecuting} variant="secondary">
            {m.emailsLibrarySaveDraft({}, { locale })}
          </Button>
          <Button
            type="button"
            disabled={save.isExecuting}
            onClick={() => write(true)}
          >
            {m.emailsLibraryPublish({}, { locale })}
          </Button>
          <p className="text-navy-blue/65 text-sm" role="status">
            {notice ??
              (publishedVersion === null
                ? m.emailsLibraryUnpublished({}, { locale })
                : m.emailsLibraryPublishedVersion(
                    { version: publishedVersion },
                    { locale }
                  ))}
          </p>
        </div>
        <p className="text-burned-orange-ink text-sm empty:hidden" role="alert">
          {error}
        </p>
        <div inert={save.isExecuting}>
          <EmailEditor
            discounts={discounts}
            locales={locales}
            publishedImageSources={publishedImageSources}
            renderPreview={previewEmailDraft}
            {...(imageCloudName && { imageCloudName })}
          />
        </div>
      </PageForm>
    </FormProvider>
  );
}
