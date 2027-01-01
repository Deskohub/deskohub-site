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
import type { AdministrationCampaignEditorContentType } from "@deskohub/workspace-admin-api";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { m } from "@/features/administration/i18n";
import type { Locale } from "@/features/i18n";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import {
  campaignAudienceIdSchema,
  campaignIdSchema,
} from "../../campaign-identifiers";
import type { AudienceOption } from "../audiences/audience-page-data.server";
import { captureCampaignOperations } from "../campaign-operation-actions.test-utils";
import {
  createInstalledPreviewScope,
  withManualPreviewEnv,
} from "../installed-campaign-controls.test-utils";

const syntheticInbox = testEmailAddress("campaign-composer-page-inbox");
const audiences: readonly AudienceOption[] = [
  {
    id: campaignAudienceIdSchema.make("synthetic-audience-1"),
    title: "Regular coworkers",
    summary: "Customers with a cowork reservation",
    singleLocale: undefined,
  },
];

mock.module("./campaign-composer-data.server", () => ({
  loadCampaignComposerOptions: async () => ({
    audiences,
    templates: [],
    adminInbox: syntheticInbox,
    publishedEmails: [],
  }),
}));
mock.module("../campaign-operations.actions", () => ({
  runCampaignOperation: mock(),
}));
mock.module("@/features/emails/admin/editor/image-upload-actions", () => ({
  authorizeEmailImageUpload: mock(),
}));

registerWorkspaceComponentTestEnv();

const { CampaignComposerPage, NewCampaignComposerPage } = await import(
  "./campaign-composer-page"
);

const campaignId = campaignIdSchema.make("synthetic-draft-campaign");
const draftCampaign: AdministrationCampaignEditorContentType = {
  id: campaignId,
  title: "Synthetic newsletter",
  delivery: "once",
  status: "draft",
  purpose: "marketing",
  templateKey: "workspace",
  audienceId: null,
  locales: ["cs-CZ"],
  createdAt: "2026-10-01T08:00:00Z",
  updatedAt: "2026-10-01T08:00:00Z",
  content: {},
};

const operations = captureCampaignOperations();
const previewScope = createInstalledPreviewScope();

const renderDraftPage = async (locale: Locale = "en-US") =>
  render(
    <RouteLocaleProvider locale={locale}>
      {await CampaignComposerPage({ campaign: draftCampaign })}
    </RouteLocaleProvider>
  );

const renderNewPage = async (locale: Locale) =>
  render(
    <RouteLocaleProvider locale={locale}>
      {await NewCampaignComposerPage()}
    </RouteLocaleProvider>
  );

describe("CampaignComposerPage", () => {
  beforeEach(() => operations.install());
  afterEach(async () => {
    cleanup();
    await previewScope.dispose();
  });
  afterAll(() => unregisterWorkspaceComponentTestEnv());

  test.each(["en-US", "cs-CZ"] as const)(
    "shows preview recipients, test send, send, save, and delete on ordinary hosts in %s",
    async (locale) => {
      const view = await withManualPreviewEnv(() => renderDraftPage(locale));

      expect(view.container.textContent).toContain(
        m.emailCampaignsComposerDraftDescription({}, { locale })
      );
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
      expect(
        view.getByRole("button", {
          name: m.emailCampaignsComposerSaveDraft({}, { locale }),
        })
      ).toBeTruthy();
      expect(
        view.getByRole("button", {
          name: m.emailCampaignsDraftDelete({}, { locale }),
        })
      ).toBeTruthy();

      fireEvent.click(
        view.getByRole("button", {
          name: m.emailCampaignsTestSendSubmit({}, { locale }),
        })
      );
      expect(view.getByRole("dialog").textContent).toContain(syntheticInbox);
    }
  );

  test("hides test-send and send controls on a verified installed preview while preserving recipient review and draft editing", async () => {
    const locale: Locale = "en-US";
    const preview = await previewScope.open();
    const view = await preview.run(
      `/${locale}/admin/email-campaigns/${campaignId}`,
      () => renderDraftPage(locale)
    );

    expect(view.container.textContent).not.toContain(
      m.emailCampaignsComposerDraftDescription({}, { locale })
    );
    expect(
      view.queryByRole("button", {
        name: m.emailCampaignsTestSendSubmit({}, { locale }),
      }) !== null
    ).toBe(false);
    expect(
      view.queryByRole("button", {
        name: m.emailCampaignsSendConfirmSubmit({}, { locale }),
      }) !== null
    ).toBe(false);
    expect(view.container.textContent).not.toContain(syntheticInbox);
    expect(
      view
        .getByRole("link", {
          name: m.emailCampaignsSendPreviewRecipients({}, { locale }),
        })
        .getAttribute("href")
    ).toBe(`/${locale}/admin/email-campaigns/${campaignId}/recipients`);
    expect(
      view.getByRole("button", {
        name: m.emailCampaignsDraftDelete({}, { locale }),
      })
    ).toBeTruthy();

    await act(async () => {
      fireEvent.change(
        view.getByRole("textbox", {
          name: m.emailCampaignsComposerTitleLabel({}, { locale }),
        }),
        { target: { value: "Edited synthetic newsletter" } }
      );
    });
    const form = view.container.querySelector("#campaign-composer");
    if (!form) throw new Error("Missing composer form");
    await act(async () => {
      fireEvent.submit(form);
    });
    expect(operations.requests("updateCampaign")).toHaveLength(1);
  });

  test("keeps send controls hidden on stale and closed installed preview scopes", async () => {
    const locale: Locale = "en-US";
    const preview = await previewScope.open();
    const path = `/${locale}/admin/email-campaigns/${campaignId}`;

    const stale = await preview.runInStaleContinuation(path, () =>
      renderDraftPage(locale)
    );
    expect(
      stale.queryByRole("button", {
        name: m.emailCampaignsTestSendSubmit({}, { locale }),
      }) !== null
    ).toBe(false);
    expect(
      stale.queryByRole("button", {
        name: m.emailCampaignsSendConfirmSubmit({}, { locale }),
      }) !== null
    ).toBe(false);
    cleanup();

    const closed = await preview.runAfterClose(path, () =>
      renderDraftPage(locale)
    );
    expect(
      closed.queryByRole("button", {
        name: m.emailCampaignsTestSendSubmit({}, { locale }),
      }) !== null
    ).toBe(false);
    expect(
      closed.queryByRole("button", {
        name: m.emailCampaignsSendConfirmSubmit({}, { locale }),
      }) !== null
    ).toBe(false);
  });

  test.each(["en-US", "cs-CZ"] as const)(
    "offers test-send guidance for a new campaign only on ordinary hosts in %s",
    async (locale) => {
      const guidance = m.emailCampaignsComposerNewDescription({}, { locale });
      const ordinary = await withManualPreviewEnv(() => renderNewPage(locale));
      expect(ordinary.container.textContent).toContain(guidance);
      cleanup();

      const preview = await previewScope.open();
      const view = await preview.run(
        `/${locale}/admin/email-campaigns/new`,
        () => renderNewPage(locale)
      );
      expect(view.container.textContent).not.toContain(guidance);
      expect(
        view.getByRole("button", {
          name: m.emailCampaignsComposerCreateDraft({}, { locale }),
        })
      ).toBeTruthy();
      expect(view.container.textContent).not.toContain(syntheticInbox);
    }
  );
});
