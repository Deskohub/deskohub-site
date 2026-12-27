import { useState } from "react";
import type { Locale } from "@/features/i18n";
import type { CampaignPurpose } from "../../body/campaign-content";
import { campaignLocales } from "../../recipient-locale";
import type { CampaignComposerPublishedEmail } from "./campaign-composer";
import {
  type CampaignComposerFields,
  hasLocaleContent,
  hasLocaleText,
  isSameLocaleContent,
  isSameLocaleText,
} from "./campaign-composer-fields";
import type { CampaignComposerForm } from "./campaign-composer-form";

/** A text in every language, with the purpose it has. */
type CampaignText = Pick<CampaignComposerFields, "locales" | "purpose">;

const textOf = ({ locales, purpose }: CampaignText): CampaignText => ({
  locales,
  purpose,
});

const linkedTextOf = (
  fields: CampaignComposerFields
): CampaignText | undefined => (fields.emailId ? textOf(fields) : undefined);

const isSameText = (
  a: CampaignText["locales"],
  b: CampaignText["locales"] | undefined
) =>
  b !== undefined &&
  campaignLocales.every((locale) => isSameLocaleContent(a[locale], b[locale]));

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
  /** The text of the email the own text started from. Saving keeps it. */
  const [emailText, setEmailText] = useState(() => linkedTextOf(saved));
  /** The own text as it last arrived in the form or was saved. */
  const [ownText, setOwnText] = useState(() => textOf(saved));

  /**
   * The purpose of the email the text comes from, while any language that email
   * has and the campaign sends still reads as in it.
   */
  const keptPurpose = (
    locales: CampaignComposerFields["locales"]
  ): CampaignPurpose | undefined =>
    emailText &&
    editable.some(
      (locale) =>
        hasLocaleText(emailText.locales[locale]) &&
        isSameLocaleText(locales[locale], emailText.locales[locale])
    )
      ? emailText.purpose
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
    if (
      saved.emailId &&
      (!hasText || isSameText(locales, emailText?.locales))
    ) {
      form.reset(saved, { keepValues: true });
      form.setValue("locales", saved.locales, { shouldDirty: true });
      form.setValue("purpose", saved.purpose, { shouldDirty: true });
      setEmailText(linkedTextOf(saved));
      setOwnText(textOf(saved));
    } else if (isSameText(locales, ownText.locales))
      form.setValue("purpose", ownText.purpose, { shouldDirty: true });
  };

  /**
   * A save sent `fields` with `purpose`. The own text comes back as it was
   * saved, with the languages the audience hides, which the server drops. The
   * form takes the purpose sent, unless another was chosen meanwhile.
   */
  const onSaved = (
    fields: CampaignComposerFields,
    purpose: CampaignPurpose
  ) => {
    if (fields.emailId) return;
    setOwnText({ locales: fields.locales, purpose });
    if (form.getValues("purpose") === fields.purpose)
      form.setValue("purpose", purpose, { shouldDirty: true });
  };

  return { keptPurpose, onSaved, purposeOf, restore };
};
