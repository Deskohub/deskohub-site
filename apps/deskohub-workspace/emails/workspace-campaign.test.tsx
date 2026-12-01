import { describe, expect, test } from "bun:test";
import { render } from "react-email";
import { workspaceCampaignPreviewProps } from "./_fixtures/workspace-campaign-preview-props";
import { WorkspaceCampaignEmail } from "./workspace-campaign";

describe("Workspace campaign email", () => {
  test("includes the campaign headline and marketing preferences link", async () => {
    const campaign = await render(
      <WorkspaceCampaignEmail {...workspaceCampaignPreviewProps} />
    );

    expect(campaign).toContain("Podzim ve Workspace");
    expect(campaign).toContain(
      `href="${workspaceCampaignPreviewProps.footer.marketingPreferencesUrl}"`
    );
  });
});
