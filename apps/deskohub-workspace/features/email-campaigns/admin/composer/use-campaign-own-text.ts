import { useState } from "react";
import type { Locale } from "@/features/i18n";
import type { CampaignPurpose } from "../../body/campaign-content";
import { campaignLocales } from "../../recipient-locale";
import type { CampaignComposerPublishedEmail } from "./campaign-composer";
import {
  type CampaignComposerFields,
  hasLocaleContent,
  isSameLocaleContent,
  isSameLocaleText,
} from "./campaign-composer-fields";
import type { CampaignComposerForm } from "./campaign-composer-form";

/** The campaign's own text as it arrived in the form, and where from. */
type TextOrigin = Pick<CampaignComposerFields, "locales" | "purpose"> & {
  readonly isEmailText: boolean;
};

const originOf = ({
  emailId,
  locales,
  purpose,
}: CampaignComposerFields): TextOrigin => ({
  locales,
  purpose,
  isEmailText: Boolean(emailId),
});

/**
 * The campaign's own text, which the form holds also while a library email is
 * picked, and the purpose it's saved with. The purpose decides who may be
 * mailed, so it's derived from the text rather than from the steps that led to
 * it: an email's text keeps the email's purpose until it's rewritten, and any
 * other text has the purpose chosen in the form. `saved` follows each refresh
 * of the page.
 */
export const useCampaignOwnText = ({
  editable,
  form,
  publishedEmails,
  saved,
}: {
  /** The locales whose text a save sends. */
  readonly editable: readonly Locale[];
  readonly form: CampaignComposerForm;
  readonly publishedEmails: readonly CampaignComposerPublishedEmail[];
  readonly saved: CampaignComposerFields;
}) => {
  const [origin, setOrigin] = useState(() => originOf(saved));

  /**
   * The purpose of the email the text comes from, while any language the
   * campaign sends still reads as in that email.
   */
  const keptPurpose = (
    locales: CampaignComposerFields["locales"]
  ): CampaignPurpose | undefined =>
    origin.isEmailText &&
    editable.some(
      (locale) =>
        hasLocaleContent(locales[locale]) &&
        isSameLocaleText(locales[locale], origin.locales[locale])
    )
      ? origin.purpose
      : undefined;

  /** The purpose a save of `fields` sends. */
  const purposeOf = ({
    emailId,
    locales,
    purpose,
  }: Pick<CampaignComposerFields, "locales" | "purpose"> & {
    readonly emailId?: string | undefined;
  }): CampaignPurpose => {
    if (!emailId) return keptPurpose(locales) ?? purpose;
    // The campaign keeps its purpose while it keeps its email, also when the
    // email was republished with another one.
    if (emailId === saved.emailId) return saved.purpose;
    return (
      publishedEmails.find((email) => email.emailId === emailId)?.purpose ??
      purpose
    );
  };

  /**
   * The campaign goes back to its own text. Without one, it starts from the
   * text of the email it was last saved with.
   */
  const restore = () => {
    const locales = form.getValues("locales");
    const hasText = campaignLocales.some((locale) =>
      hasLocaleContent(locales[locale])
    );
    const isUnchanged = campaignLocales.every((locale) =>
      isSameLocaleContent(locales[locale], origin.locales[locale])
    );
    if (saved.emailId && (!hasText || (isUnchanged && origin.isEmailText))) {
      form.reset(saved, { keepValues: true });
      form.setValue("locales", saved.locales, { shouldDirty: true });
      form.setValue("purpose", saved.purpose, { shouldDirty: true });
      setOrigin(originOf(saved));
    } else if (isUnchanged)
      form.setValue("purpose", origin.purpose, { shouldDirty: true });
  };

  /**
   * A text that never was an email's arrives anew each time it's saved, with
   * the languages the audience hides, which the server drops. An email's text
   * stays that email's.
   */
  const onSaved = (fields: CampaignComposerFields) => {
    if (!(fields.emailId || origin.isEmailText)) setOrigin(originOf(fields));
  };

  return { keptPurpose, onSaved, purposeOf, restore };
};
