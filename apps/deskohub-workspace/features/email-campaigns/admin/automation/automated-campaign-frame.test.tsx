import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import type { AutomationDetail } from "@deskohub/workspace-admin-api";
import { cleanup, render } from "@testing-library/react";
import { formatAdministrationDateTime } from "@/features/administration/components";
import { m } from "@/features/administration/i18n";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import { workspaceUseAction } from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import {
  createInstalledPreviewScope,
  withManualPreviewEnv,
} from "../installed-campaign-controls.test-utils";
import {
  activeVersionFixture,
  automatedCampaignFixture,
  automationDetailFixture,
  fixtureCampaignId,
} from "./activation/automation-detail.test-utils";

const locale = "en-US";

// The real request-locale module reads the route locale from next/root-params.
mock.module("next/root-params", () => ({ locale: async () => locale }));
const requestLocale = await import("@/features/i18n/server/request-locale");
mock.module("@/features/i18n/server/request-locale", () => ({
  ...requestLocale,
  getRequestLocale: async () => locale,
}));
mock.module("../campaign-operations.actions", () => ({
  runCampaignOperation: mock(),
}));

registerWorkspaceComponentTestEnv();

const { AutomatedCampaignFrame } = await import("./automated-campaign-frame");

const title = "Synthetic welcome series";
const previewScope = createInstalledPreviewScope();

const renderFrame = async (
  automation: AutomationDetail,
  section: "flow" | "email" | "preview" | "runs" = "flow"
) =>
  render(
    <RouteLocaleProvider locale={locale}>
      {
        await AutomatedCampaignFrame({
          automated: {
            campaign: automatedCampaignFixture(title),
            automation,
          },
          section,
          children: <p data-testid="section-content" />,
        })
      }
    </RouteLocaleProvider>
  );

const sectionLinks = (view: Awaited<ReturnType<typeof renderFrame>>) =>
  Array.from(
    view
      .getByRole("navigation", {
        name: m.emailAutomationsSectionsLabel({}, { locale }),
      })
      .querySelectorAll("a")
  );

describe("AutomatedCampaignFrame", () => {
  beforeEach(() => {
    workspaceUseAction.mockReset();
    workspaceUseAction.mockImplementation(() => ({
      execute: mock(),
      isExecuting: false,
    }));
  });
  afterEach(async () => {
    cleanup();
    await previewScope.dispose();
  });
  afterAll(() => unregisterWorkspaceComponentTestEnv());

  test("links every section of the campaign and marks the current one", async () => {
    const view = await renderFrame(automationDetailFixture(), "preview");
    const links = sectionLinks(view);

    expect(
      links.map((link) => new URL(link.href, "https://deskohub.test").pathname)
    ).toEqual([
      `/${locale}/admin/email-campaigns/${fixtureCampaignId}`,
      `/${locale}/admin/email-campaigns/${fixtureCampaignId}/email`,
      `/${locale}/admin/email-campaigns/${fixtureCampaignId}/preview`,
      `/${locale}/admin/email-campaigns/${fixtureCampaignId}/runs`,
    ]);
    expect(links.map((link) => link.getAttribute("aria-current"))).toEqual([
      null,
      null,
      "page",
      null,
    ]);
    expect(links.map((link) => link.textContent)).toEqual([
      m.emailAutomationsSectionFlow({}, { locale }),
      m.emailAutomationsSectionEmail({}, { locale }),
      m.emailAutomationsSectionPreview({}, { locale }),
      m.emailAutomationsSectionRuns({}, { locale }),
    ]);
  });

  test("titles the page and renders the section below the tabs", async () => {
    const view = await renderFrame(automationDetailFixture());

    expect(view.getByRole("heading", { level: 1 }).textContent).toBe(title);
    const content = view.getByTestId("section-content");
    expect(
      view.getByRole("navigation").compareDocumentPosition(content) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  test("says a draft was never activated and has no pending changes", async () => {
    const view = await renderFrame(automationDetailFixture());

    expect(
      view.queryByText(m.emailAutomationsNeverActivated({}, { locale }))
    ).not.toBeNull();
    expect(
      view.queryByText(m.emailAutomationsPendingChanges({}, { locale }))
    ).toBeNull();
  });

  test("names the live version and flags its pending changes", async () => {
    const version = activeVersionFixture(2);
    const view = await renderFrame(
      automationDetailFixture({
        status: "active",
        activeVersion: version,
        versionCount: 2,
        pendingChanges: true,
      })
    );

    expect(
      view.queryByText(
        m.emailAutomationsVersionLive(
          {
            version: 2,
            date: formatAdministrationDateTime(version.activatedAt, locale),
          },
          { locale }
        )
      )
    ).not.toBeNull();
    expect(
      view.queryByText(m.emailAutomationsPendingChanges({}, { locale }))
    ).not.toBeNull();
    expect(
      view.queryByText(m.emailAutomationsNeverActivated({}, { locale }))
    ).toBeNull();
  });

  test.each([
    {
      name: "draft",
      automation: automationDetailFixture({ status: "draft" }),
      expectedLink: m.emailAutomationActivationPreviewChanges({}, { locale }),
    },
    {
      name: "active with pending changes",
      automation: automationDetailFixture({
        status: "active",
        activeVersion: activeVersionFixture(),
        versionCount: 1,
        pendingChanges: true,
        activation: { _tag: "Published" },
      }),
      expectedLink: m.emailAutomationActivationPreviewChanges({}, { locale }),
    },
    {
      name: "paused",
      automation: automationDetailFixture({
        status: "paused",
        pausedAt: "2026-10-04T08:00:00.000Z",
        activeVersion: activeVersionFixture(),
        versionCount: 1,
        activation: { _tag: "Published" },
      }),
      expectedLink: null,
    },
  ])(
    "hides execution-state buttons for a $name automation on a verified installed preview while preserving navigation",
    async ({ automation, expectedLink }) => {
      const preview = await previewScope.open();
      const view = await preview.run(
        `/${locale}/admin/email-campaigns/${fixtureCampaignId}`,
        () => renderFrame(automation)
      );

      expect(view.queryAllByRole("button")).toHaveLength(0);
      const links = sectionLinks(view);
      expect(links).toHaveLength(4);
      expect(links[2]?.textContent).toBe(
        m.emailCampaignsEmailPreviewHeading({}, { locale })
      );
      expect(
        view.queryByRole("link", {
          name: m.emailAutomationActivationPreviewAndActivate({}, { locale }),
        })
      ).toBeNull();
      if (expectedLink) {
        expect(
          view
            .getAllByRole("link", { name: expectedLink })
            .map((link) => link.getAttribute("href"))
        ).toContain(
          `/${locale}/admin/email-campaigns/${fixtureCampaignId}/preview`
        );
      }
      expect(view.getByTestId("section-content")).toBeTruthy();
    }
  );

  test("keeps execution-state buttons hidden on stale and closed installed preview continuations", async () => {
    const active = automationDetailFixture({
      status: "active",
      activeVersion: activeVersionFixture(),
      versionCount: 1,
      activation: { _tag: "Published" },
    });
    const preview = await previewScope.open();

    const stale = await preview.runInStaleContinuation(
      `/${locale}/admin/email-campaigns/${fixtureCampaignId}`,
      () => renderFrame(active)
    );
    expect(stale.queryAllByRole("button")).toHaveLength(0);
    cleanup();

    const closed = await preview.runAfterClose(
      `/${locale}/admin/email-campaigns/${fixtureCampaignId}`,
      () => renderFrame(active)
    );
    expect(closed.queryAllByRole("button")).toHaveLength(0);
  });

  test("keeps lifecycle controls on ordinary hosts including manual preview env", async () => {
    const view = await withManualPreviewEnv(() =>
      renderFrame(
        automationDetailFixture({
          status: "active",
          activeVersion: activeVersionFixture(),
          versionCount: 1,
          activation: { _tag: "Published" },
        })
      )
    );

    expect(
      view.getByRole("button", {
        name: m.emailAutomationActivationPause({}, { locale }),
      })
    ).toBeTruthy();
    expect(
      view.getByRole("button", {
        name: m.emailAutomationActivationArchive({}, { locale }),
      })
    ).toBeTruthy();
  });
});
