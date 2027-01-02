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
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
} from "@testing-library/react";
import { m } from "@/features/administration/i18n";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { campaignIdSchema } from "../../campaign-identifiers";
import { captureCampaignOperations } from "../campaign-operation-actions.test-utils";

mock.module("../campaign-operations.actions", () => ({
  runCampaignOperation: mock(),
}));

registerWorkspaceComponentTestEnv();

const { CampaignConfirmSendDialog } = await import(
  "./campaign-confirm-send-dialog"
);

const campaignId = campaignIdSchema.make("synthetic-campaign");
const audienceId = "synthetic-audience";
const operations = captureCampaignOperations();

const campaignFixture = (
  overrides: Partial<{
    readonly title: string;
    readonly purpose: "marketing" | "operational";
    readonly audienceId: string | null;
    readonly locales: readonly string[];
  }> = {}
) => ({
  id: campaignId,
  title: "Spring hours",
  purpose: "marketing" as const,
  templateKey: "workspace" as const,
  delivery: "once" as const,
  status: "draft" as const,
  audienceId,
  locales: ["cs-CZ", "en-US"],
  createdAt: "2026-10-01T08:00:00.000Z",
  updatedAt: "2026-10-01T08:00:00.000Z",
  content: {},
  ...overrides,
});

const audienceFixture = (title = "Regular visitors") => ({
  id: audienceId,
  title,
  filter: { _tag: "Group", operator: "and", filters: [] },
  archivedAt: null,
  createdAt: "2026-10-01T08:00:00.000Z",
  updatedAt: "2026-10-01T08:00:00.000Z",
});

const recipientsFixture = (
  count: number,
  overrides: Partial<{
    readonly audienceTitle: string | null;
    readonly totalRecipients: number | null;
    readonly locales: readonly string[];
    readonly previewToken: string | null;
  }> = {}
) => ({
  recipients: Array.from({ length: count }, (_, index) => ({
    customerId: `cust-${index + 1}`,
    locale: index % 2 === 0 ? "cs-CZ" : "en-US",
    email: testEmailAddress(`synthetic-${index + 1}`),
  })),
  exclusions: [],
  duplicates: [],
  audienceTitle: "Regular visitors",
  totalRecipients: count,
  locales: ["cs-CZ", "en-US"],
  previewToken: `preview-token-${count}`,
  ...overrides,
});

const openDialog = async (
  locale: "en-US" | "cs-CZ" = "en-US",
  unsavedChanges = false
) => {
  const view = render(
    <RouteLocaleProvider locale={locale}>
      <CampaignConfirmSendDialog
        campaignId={campaignId}
        unsavedChanges={unsavedChanges}
      />
    </RouteLocaleProvider>
  );
  await act(async () => {
    fireEvent.click(
      view.getByRole("button", {
        name: m.emailCampaignsSendConfirmSubmit({}, { locale }),
      })
    );
  });
  return view;
};

const dialogSubmitButton = (dialog: HTMLElement) => {
  const button = within(dialog)
    .getAllByRole("button")
    .find((candidate) => candidate.getAttribute("type") === "submit");
  if (!button) throw new Error("Submit button not found in dialog");
  return button;
};

beforeEach(() => {
  operations.install();
});

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await unregisterWorkspaceComponentTestEnv();
});

describe("CampaignConfirmSendDialog", () => {
  test("labels the close button in Czech on a Czech route", async () => {
    const view = await openDialog("cs-CZ");

    expect(view.getByRole("button", { name: "Zavřít" })).toBeTruthy();
  });

  test("loads fresh campaign, audience, languages, and recipient count on open and disables submit while loading", async () => {
    const view = await openDialog("en-US");
    const dialog = view.getByRole("dialog");

    expect(operations.requests("getCampaign")).toHaveLength(1);
    expect(operations.requests("previewCampaignRecipients")).toHaveLength(1);
    expect(dialogSubmitButton(dialog).hasAttribute("disabled")).toBe(true);

    operations.respond("getCampaign", {
      _tag: "Success",
      output: campaignFixture(),
    });
    expect(operations.requests("getCampaignAudience")).toHaveLength(1);
    expect(dialogSubmitButton(dialog).hasAttribute("disabled")).toBe(true);

    operations.respond("getCampaignAudience", {
      _tag: "Success",
      output: audienceFixture("Regular visitors"),
    });
    operations.respond("previewCampaignRecipients", {
      _tag: "Success",
      output: recipientsFixture(3),
    });

    expect(within(dialog).getByText("Spring hours")).toBeTruthy();
    expect(within(dialog).getByText("Regular visitors")).toBeTruthy();
    expect(within(dialog).getByText("Čeština, English")).toBeTruthy();
    expect(
      within(dialog).getByText(
        m.emailCampaignsSendConfirmRecipientCount(
          { count: 3 },
          { locale: "en-US" }
        )
      )
    ).toBeTruthy();
    // Never renders individual recipient emails.
    expect(dialog.textContent).not.toContain(testEmailAddress("synthetic-1"));
    expect(dialogSubmitButton(dialog).hasAttribute("disabled")).toBe(false);
    expect(dialogSubmitButton(dialog).textContent).toBe(
      m.emailCampaignsSendConfirmSubmitWithCount(
        { count: 3 },
        { locale: "en-US" }
      )
    );
  });

  test("disables submit when recipient count is 0", async () => {
    const view = await openDialog("en-US");
    const dialog = view.getByRole("dialog");

    operations.respond("getCampaign", {
      _tag: "Success",
      output: campaignFixture(),
    });
    operations.respond("getCampaignAudience", {
      _tag: "Success",
      output: audienceFixture("Empty segment"),
    });
    operations.respond("previewCampaignRecipients", {
      _tag: "Success",
      output: recipientsFixture(0, { audienceTitle: "Empty segment" }),
    });

    expect(within(dialog).getByText("Spring hours")).toBeTruthy();
    expect(within(dialog).getByText("Empty segment")).toBeTruthy();
    expect(
      within(dialog).getByText(
        m.emailCampaignsSendConfirmRecipientCount(
          { count: 0 },
          { locale: "en-US" }
        )
      )
    ).toBeTruthy();
    expect(dialogSubmitButton(dialog).hasAttribute("disabled")).toBe(true);
  });

  test("shows a no-audience state and disables submit when the campaign has no audience", async () => {
    const view = await openDialog("en-US");
    const dialog = view.getByRole("dialog");

    operations.respond("getCampaign", {
      _tag: "Success",
      output: campaignFixture({ audienceId: null }),
    });
    operations.respond("previewCampaignRecipients", {
      _tag: "Failure",
      code: "campaign-audience-missing",
      message: "No audience",
    });

    expect(within(dialog).getByText("Spring hours")).toBeTruthy();
    expect(
      within(dialog).getByText(
        m.emailCampaignsSendConfirmNoAudience({}, { locale: "en-US" })
      )
    ).toBeTruthy();
    expect(dialogSubmitButton(dialog).hasAttribute("disabled")).toBe(true);
  });

  test("disables submit and offers retry when recipient loading fails", async () => {
    const view = await openDialog("en-US");
    const dialog = view.getByRole("dialog");

    operations.respond("getCampaign", {
      _tag: "Success",
      output: campaignFixture(),
    });
    operations.respond("getCampaignAudience", {
      _tag: "Success",
      output: audienceFixture(),
    });
    operations.respond("previewCampaignRecipients", {
      _tag: "Failure",
      code: "recipient-resolution-unavailable",
      message: "Unavailable",
    });

    expect(dialogSubmitButton(dialog).hasAttribute("disabled")).toBe(true);
    const retry = within(dialog).getByRole("button", {
      name: m.emailCampaignsRecipientPreviewTryAgain({}, { locale: "en-US" }),
    });
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(operations.requests("previewCampaignRecipients")).toHaveLength(2);
  });

  test("reloads fresh when closed and reopened", async () => {
    const view = await openDialog("en-US");
    operations.respond("getCampaign", {
      _tag: "Success",
      output: campaignFixture(),
    });
    operations.respond("getCampaignAudience", {
      _tag: "Success",
      output: audienceFixture(),
    });
    operations.respond("previewCampaignRecipients", {
      _tag: "Success",
      output: recipientsFixture(2),
    });

    await act(async () => {
      fireEvent.click(
        view.getByRole("button", {
          name: m.emailCampaignsSendConfirmCancel({}, { locale: "en-US" }),
        })
      );
    });
    await act(async () => {
      fireEvent.click(
        view.getByRole("button", {
          name: m.emailCampaignsSendConfirmSubmit({}, { locale: "en-US" }),
        })
      );
    });

    expect(operations.requests("getCampaign")).toHaveLength(2);
    expect(operations.requests("previewCampaignRecipients")).toHaveLength(2);
  });

  test("passes previewToken on confirm and reloads fresh count when server reports recipients-changed", async () => {
    const view = await openDialog("en-US");
    const dialog = view.getByRole("dialog");

    operations.respond("getCampaign", {
      _tag: "Success",
      output: campaignFixture(),
    });
    operations.respond("getCampaignAudience", {
      _tag: "Success",
      output: audienceFixture("Regular visitors"),
    });
    operations.respond("previewCampaignRecipients", {
      _tag: "Success",
      output: recipientsFixture(3, { previewToken: "token-v1" }),
    });

    const input = within(dialog).getByLabelText(
      m.emailCampaignsSendConfirmCodeLabel({}, { locale: "en-US" })
    );
    await act(async () => {
      fireEvent.input(input, { target: { value: "ABCD-EFGH" } });
    });
    await act(async () => {
      fireEvent.click(dialogSubmitButton(dialog));
    });

    expect(operations.requests("sendCampaign")).toEqual([
      {
        operation: "sendCampaign",
        input: {
          campaignId,
          confirmationCode: "ABCD-EFGH",
          confirmedPreviewToken: "token-v1",
        },
      },
    ]);

    operations.respond("sendCampaign", {
      _tag: "Failure",
      code: "recipients-changed",
      message: "Recipients changed",
    });

    expect(
      within(dialog).getByText(
        m.emailCampaignsSendConfirmRecipientsChanged({}, { locale: "en-US" })
      )
    ).toBeTruthy();
    expect(operations.requests("previewCampaignRecipients")).toHaveLength(2);

    operations.respond("getCampaign", {
      _tag: "Success",
      output: campaignFixture(),
    });
    operations.respond("getCampaignAudience", {
      _tag: "Success",
      output: audienceFixture("Regular visitors"),
    });
    operations.respond("previewCampaignRecipients", {
      _tag: "Success",
      output: recipientsFixture(2, { previewToken: "token-v2" }),
    });

    expect(
      within(dialog).getByText(
        m.emailCampaignsSendConfirmRecipientCount(
          { count: 2 },
          { locale: "en-US" }
        )
      )
    ).toBeTruthy();
    expect(dialogSubmitButton(dialog).textContent).toBe(
      m.emailCampaignsSendConfirmSubmitWithCount(
        { count: 2 },
        { locale: "en-US" }
      )
    );
  });
});
