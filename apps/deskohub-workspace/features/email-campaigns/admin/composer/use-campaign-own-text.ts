import { Equal } from "effect";
import { useState } from "react";
import type { CampaignPurpose } from "../../body/campaign-content";
import type { CampaignComposerFields } from "./campaign-composer-fields";
import type { CampaignComposerForm } from "./campaign-composer-form";

/**
 * The text an administrator returns to when a campaign stops using a library
 * email, with the purpose it was written for: unsaved text the form holds,
 * otherwise what the campaign was last saved with, which is its email's text
 * while it's linked. `saved` follows each refresh of the page.
 */
export const useCampaignOwnText = (
  form: CampaignComposerForm,
  saved: CampaignComposerFields
) => {
  /** The purpose an email replaced, while the same email stays saved. */
  const [left, setLeft] = useState<{
    readonly purpose: CampaignPurpose;
    readonly savedEmailId: CampaignComposerFields["emailId"];
  }>();

  /** An email replaces the campaign's own text. */
  const leave = () =>
    setLeft({
      purpose: form.getValues("purpose"),
      savedEmailId: saved.emailId,
    });

  /** The campaign goes back to its own text. */
  const restore = () => {
    const written = !Equal.equals(
      form.getValues("locales"),
      form.formState.defaultValues?.locales
    );
    if (saved.emailId && !written) {
      form.setValue("locales", saved.locales);
      form.reset(saved, { keepValues: true });
    }
    form.setValue(
      "purpose",
      left && left.savedEmailId === saved.emailId
        ? left.purpose
        : saved.purpose,
      { shouldDirty: true }
    );
  };

  return { leave, restore };
};
