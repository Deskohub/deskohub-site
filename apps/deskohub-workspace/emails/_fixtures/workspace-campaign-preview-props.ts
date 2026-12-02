import type { WorkspaceCampaignEmailProps } from "@deskohub/workspace-backend/emails/workspace-campaign";
import { createElement } from "react";
import { CampaignBodyContent } from "@/features/email-campaigns/body/campaign-body-content";
import { workspaceSiteConstants } from "@/shared/utils";
import { WorkspaceCampaignFooter } from "../_components/workspace-campaign-footer";

const text = (value: string) => ({ type: "text", text: value });

const paragraph = (value: string) => ({
  type: "paragraph",
  content: [text(value)],
});

export const workspaceCampaignPreviewProps = {
  locale: "cs-CZ",
  preview: "Nové zasedačky a podzimní akce ve Workspace",
  body: createElement(CampaignBodyContent, {
    locale: "cs-CZ",
    body: {
      formatVersion: 1,
      doc: {
        type: "doc",
        content: [
          {
            type: "heading",
            attrs: { level: 1 },
            content: [text("Podzim ve Workspace")],
          },
          paragraph(
            "Otevřeli jsme dvě nové zasedací místnosti a prodloužili otevírací dobu."
          ),
          {
            type: "bulletList",
            content: [
              {
                type: "listItem",
                content: [paragraph("Zasedačka pro 8 lidí")],
              },
              { type: "listItem", content: [paragraph("Otevřeno do 22:00")] },
            ],
          },
          { type: "horizontalRule" },
          {
            type: "ctaButton",
            attrs: {
              label: "Rezervovat",
              href: `https://${workspaceSiteConstants.brand.domain}/cs-CZ/meeting-room`,
            },
          },
        ],
      },
    },
  }),
  footer: WorkspaceCampaignFooter.Marketing({
    marketingPreferencesUrl: `https://${workspaceSiteConstants.brand.domain}/cs-CZ/marketing-preferences/access?token=preview`,
  }),
} satisfies WorkspaceCampaignEmailProps;
