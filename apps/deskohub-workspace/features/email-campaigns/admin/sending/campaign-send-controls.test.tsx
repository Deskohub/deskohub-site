import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { cleanup, render } from "@testing-library/react";
import { m } from "@/features/administration/i18n";
import type { Locale } from "@/features/i18n";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import { workspaceUseAction } from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { campaignIdSchema } from "../../campaign-identifiers";

mock.module("../campaign-operations.actions", () => ({
  runCampaignOperation: mock(),
}));

registerWorkspaceComponentTestEnv();

const { CampaignSendControls } = await import("./campaign-send-controls");

const campaignId = campaignIdSchema.make("synthetic-send-controls-campaign");
const adminInbox = testEmailAddress("campaign-send-controls-inbox");

const renderControls = (locale: Locale, allowSending?: boolean) =>
  render(
    <RouteLocaleProvider locale={locale}>
      <CampaignSendControls
        adminInbox={adminInbox}
        allowSending={allowSending}
        campaignId={campaignId}
        contentLocales={["cs-CZ"]}
        unsavedChanges={false}
      />
    </RouteLocaleProvider>
  );

describe("CampaignSendControls", () => {
  beforeEach(() => {
    workspaceUseAction.mockReset();
    workspaceUseAction.mockImplementation(() => ({
      execute: mock(),
      isExecuting: false,
    }));
  });
  afterEach(() => cleanup());
  afterAll(() => unregisterWorkspaceComponentTestEnv());

  test.each(["en-US", "cs-CZ"] as const)(
    "renders recipient preview, test send, and send controls by default in %s",
    (locale) => {
      const view = renderControls(locale);

      expect(
        view
          .getByRole("link", {
            name: m.emailCampaignsSendPreviewRecipients({}, { locale }),
          })
          .getAttribute("href")
      ).toBe(`/${locale}/admin/email-campaigns/${campaignId}/recipients`);
      expect(
        view.getByRole("button", {
          name: m.emailCampaignsTestSendSubmit({}, { locale }),
        })
      ).toBeTruthy();
      expect(
        view.getByRole("button", {
          name: m.emailCampaignsSendConfirmSubmit({}, { locale }),
        })
      ).toBeTruthy();
    }
  );

  test.each(["en-US", "cs-CZ"] as const)(
    "hides test-send and send controls when allowSending is false while keeping recipient preview in %s",
    (locale) => {
      const view = renderControls(locale, false);

      expect(
        view
          .getByRole("link", {
            name: m.emailCampaignsSendPreviewRecipients({}, { locale }),
          })
          .getAttribute("href")
      ).toBe(`/${locale}/admin/email-campaigns/${campaignId}/recipients`);
      expect(view.queryAllByRole("button")).toHaveLength(0);
    }
  );
});
