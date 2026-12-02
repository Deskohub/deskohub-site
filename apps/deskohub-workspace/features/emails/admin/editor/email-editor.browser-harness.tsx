import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import {
  administrationInputParseOptions,
  EmailDraft,
  EmailId,
} from "@deskohub/workspace-admin-api";
import { Schema } from "effect";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { FormProvider, useForm } from "react-hook-form";
import { isLocale, type Locale } from "@/features/i18n";
import { RouteLocaleProvider } from "@/features/i18n/route-locale";
import { Button } from "@/shared/components/ui/button";
import { ReusableEmailForm } from "../library/email-library-forms";
// The harness composes the editor as a host page does: through its concrete modules.
import type { EmailDraftFormValues } from "./email-draft-form";
import { EmailEditor, type EmailEditorProps } from "./email-editor";
import {
  fixtureDiscount,
  fixtureDraft,
  fixtureImageCloudName,
} from "./email-editor.fixtures.test-utils";
import type {
  EmailPreviewRenderer,
  EmailPreviewValues,
} from "./email-preview-panel";
import type { EmailEditorDiscount } from "./email-values-section";

const mountPoint = document.getElementById("editor-root");
if (!mountPoint) throw new Error("The editor harness root is missing.");
const mountLocale = mountPoint.dataset.locale;
if (!isLocale(mountLocale))
  throw new Error("The editor harness locale is missing.");
const locale: Locale = mountLocale;
const initialDraft: EmailDraftFormValues = mountPoint.dataset.draft
  ? Schema.decodeUnknownSync(
      EmailDraft,
      administrationInputParseOptions
    )(JSON.parse(mountPoint.dataset.draft))
  : fixtureDraft;

/** Synthetic sample values the host supplies; the rest show by name. */
const sampleValues: EmailPreviewValues = {
  customer_name: { _tag: "Resolved", value: "Jana Nováková" },
};

const sampleText = (
  name: string | undefined,
  values: EmailPreviewValues = {}
) => {
  const sample = name ? values[name] : undefined;
  if (!sample) return `[${name ?? ""}]`;
  return sample._tag === "Resolved" ? String(sample.value) : sample.text;
};

const plainText = (
  parts: readonly { _tag: string; text?: string; name?: string }[] = [],
  values?: EmailPreviewValues
) =>
  parts
    .map((part) =>
      part._tag === "Text" ? (part.text ?? "") : sampleText(part.name, values)
    )
    .join("");

const htmlEscapes: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};

const escapeHtml = (text: string) =>
  text.replace(/[&<>"]/g, (character) => htmlEscapes[character] ?? character);

/**
 * A stand-in for the preview Server Action: shows the language's texts in
 * structure order, with the supplied sample values and other value names in
 * brackets.
 */
const renderPreview: EmailPreviewRenderer = async ({
  draft,
  locale: language,
  values,
}) => {
  const translation = draft.translations?.[language];
  const subject = plainText(translation?.subject, values);
  const body = (draft.structure ?? [])
    .flatMap((component) =>
      [component.textKey, component.labelKey, component.altKey].flatMap(
        (key) =>
          key
            ? [
                `<p>${escapeHtml(plainText(translation?.texts?.[key], values))}</p>`,
              ]
            : []
      )
    )
    .join("");
  return {
    data: {
      subject,
      html: `<!doctype html><html lang="${language}"><body style="font-family:sans-serif;padding:16px"><h1 style="font-size:18px">${escapeHtml(subject)}</h1>${body}</body></html>`,
    },
  };
};

const discounts: readonly EmailEditorDiscount[] = [fixtureDiscount];

const editorProps: EmailEditorProps = {
  discounts,
  imageCloudName: fixtureImageCloudName,
  // The Workspace's languages, as the host passes them.
  locales: supportedLocales,
  renderPreview,
  values: sampleValues,
};

function EmailEditorHarness() {
  const form = useForm<EmailDraftFormValues, unknown, EmailDraft>({
    resolver: effectSchemaResolver(EmailDraft, administrationInputParseOptions),
    defaultValues: initialDraft,
  });
  const [saved, setSaved] = useState<string>("");
  return (
    <RouteLocaleProvider locale={locale}>
      <main className="mx-auto max-w-350 p-4">
        <FormProvider {...form}>
          <form
            onSubmit={form.handleSubmit(
              (draft) => setSaved(JSON.stringify({ saved: draft })),
              () => setSaved(JSON.stringify({ invalid: true }))
            )}
          >
            <EmailEditor {...editorProps} />
            <div className="mt-4 flex gap-2">
              <Button type="submit">Save draft</Button>
              <Button onClick={() => form.reset(initialDraft)} type="button">
                Reset draft
              </Button>
            </div>
          </form>
        </FormProvider>
        <output className="hidden" data-testid="saved">
          {saved}
        </output>
      </main>
    </RouteLocaleProvider>
  );
}

createRoot(mountPoint).render(
  mountPoint.dataset.reusable ? (
    <RouteLocaleProvider locale={locale}>
      <main className="mx-auto max-w-350 p-4">
        <ReusableEmailForm
          discounts={discounts}
          draft={initialDraft}
          emailId={EmailId.make("synthetic-reusable-email")}
          imageCloudName={fixtureImageCloudName}
          publishedImageSources={[]}
          publishedVersion={null}
        />
      </main>
    </RouteLocaleProvider>
  ) : (
    <EmailEditorHarness />
  )
);
