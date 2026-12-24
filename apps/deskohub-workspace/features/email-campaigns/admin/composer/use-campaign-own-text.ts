import { useState } from "react";
import { campaignLocales } from "../../recipient-locale";
import {
  type CampaignComposerFields,
  hasLocaleContent,
  sameLocaleContents,
} from "./campaign-composer-fields";
import type { CampaignComposerForm } from "./campaign-composer-form";

/**
 * A campaign text with the purpose it was written for. They're one value,
 * because the purpose decides who may be mailed the text.
 */
type CampaignText = Pick<CampaignComposerFields, "locales" | "purpose">;

const textOf = ({ locales, purpose }: CampaignText): CampaignText => ({
  locales,
  purpose,
});

const hasContent = ({ locales }: CampaignText) =>
  campaignLocales.some((locale) => hasLocaleContent(locales[locale]));

/**
 * The text an administrator returns to when a campaign stops using a library
 * email: the one the email replaced, otherwise the one the campaign was last
 * saved with, which is its email's while it's linked. `saved` follows each
 * refresh of the page.
 */
export const useCampaignOwnText = (
  form: CampaignComposerForm,
  saved: CampaignComposerFields
) => {
  /** The text an email replaced, while an email is picked. */
  const [replaced, setReplaced] = useState<
    CampaignText & { readonly outlivedSave: boolean }
  >();

  /** An email replaces the campaign's own text. */
  const leave = () =>
    setReplaced({ ...textOf(form.getValues()), outlivedSave: false });

  /** The campaign goes back to its own text. */
  const restore = () => {
    // The saved email's own text is mailed to whom that email may be.
    const isSavedText =
      replaced?.outlivedSave &&
      sameLocaleContents(replaced.locales, saved.locales);
    const { locales, purpose } = replaced && !isSavedText ? replaced : saved;
    if (saved.emailId) form.reset(saved, { keepValues: true });
    form.setValue("locales", locales, { shouldDirty: true });
    form.setValue("purpose", purpose, { shouldDirty: true });
    setReplaced(undefined);
  };

  /**
   * A save with an email drops the replaced text on the server, so only this
   * page still holds it. A purpose chosen without writing is forgotten: it
   * would otherwise apply to the saved email's text.
   */
  const keepWritten = () =>
    setReplaced((text) => {
      if (!text || text.outlivedSave) return text;
      const written = !sameLocaleContents(text.locales, saved.locales);
      if (!written && saved.emailId) return undefined;
      const own = textOf(written ? text : saved);
      return hasContent(own) ? { ...own, outlivedSave: true } : undefined;
    });

  return { keepWritten, leave, restore };
};
