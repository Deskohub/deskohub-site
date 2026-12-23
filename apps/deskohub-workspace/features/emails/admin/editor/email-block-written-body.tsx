"use client";

import { m } from "@/features/administration/i18n";
import { CampaignBodyEditor } from "@/features/email-campaigns/admin/editor/campaign-body-editor";
import {
  type CampaignBodyNode,
  campaignBodyFormatVersion,
} from "@/features/email-campaigns/body/campaign-body-document";
import { emptyCampaignBody } from "@/features/email-campaigns/body/campaign-body-rules";
import type { Locale } from "@/features/i18n";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { useEmailBlock } from "./email-block-controls";
import {
  EmailFieldProblems,
  useEmailFieldProblems,
} from "./email-editor-context";
import { emailEditorFieldIds } from "./email-editor-field-ids";
import { emailEditorLanguageName } from "./email-editor-problems";
import { withEmailSetting } from "./email-structure-blocks";

/** A body written separately in each language, edited in `contentLocale`. */
export function EmailBlockWrittenBody({
  contentLocale,
  index,
}: {
  readonly contentLocale: Locale;
  readonly index: number;
}) {
  const locale = useRouteLocale();
  const [component, update] = useEmailBlock(index);
  const fieldId = emailEditorFieldIds.text(contentLocale, component?.id ?? "");
  const { invalid } = useEmailFieldProblems(fieldId);
  if (!component) return null;
  const writeBody = (doc: CampaignBodyNode) =>
    update(
      withEmailSetting(component, "bodies", {
        ...component.bodies,
        [contentLocale]: { formatVersion: campaignBodyFormatVersion, doc },
      })
    );
  return (
    <div className="space-y-1.5">
      <CampaignBodyEditor
        contentLocale={contentLocale}
        id={fieldId}
        invalid={invalid}
        // The editor keeps its own document, so each language gets a new one.
        key={contentLocale}
        label={m.emailCampaignsComposerBodyEditorLabel(
          { language: emailEditorLanguageName(contentLocale) },
          { locale }
        )}
        onChange={writeBody}
        value={component.bodies?.[contentLocale]?.doc ?? emptyCampaignBody}
      />
      <EmailFieldProblems fieldId={fieldId} />
    </div>
  );
}
