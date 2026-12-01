import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import { renderEmailRichText } from "../../emails/body/email-rich-text";
import type { CampaignBodyDocument } from "./campaign-body-document";

/** Renders a campaign body as React Email components in its `locale`. */
export function CampaignBodyContent({
  body,
  locale,
}: {
  readonly body: CampaignBodyDocument;
  readonly locale: Locale;
}) {
  return renderEmailRichText(body.doc, { locale });
}
