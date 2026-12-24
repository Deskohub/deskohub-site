import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
  type AutomationTriggerKind,
  EmailId,
} from "@deskohub/workspace-admin-api";
import { m } from "@/features/administration/i18n";
import type { Locale } from "@/features/i18n";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import { workspaceUseAction } from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import {
  campaignAudienceIdSchema,
  campaignIdSchema,
} from "../../campaign-identifiers";
import type { CampaignDelivery } from "../../campaign-states";
import type { AudienceOption } from "../audiences/audience-page-data.server";
import {
  type CampaignComposerFields,
  newCampaignComposerFields,
} from "./campaign-composer-fields";

mock.module("../campaign-operations.actions", () => ({
  runCampaignOperation: mock(),
}));
mock.module("@/features/emails/admin/editor/image-upload-actions", () => ({
  authorizeEmailImageUpload: mock(),
}));

registerWorkspaceComponentTestEnv();
// React DOM detects the DOM when it loads, so it loads after it.
const { act, cleanup, fireEvent, render, within } = await import(
  "@testing-library/react"
);
const { captureCampaignOperations } = await import(
  "../campaign-operation-actions.test-utils"
);
const operations = captureCampaignOperations();

beforeEach(() => {
  workspaceUseAction.mockReset();
  workspaceUseAction.mockImplementation(() => ({
    execute: mock(),
    isExecuting: false,
  }));
});
afterEach(cleanup);
afterAll(unregisterWorkspaceComponentTestEnv);

const audiences: readonly AudienceOption[] = [
  {
    id: campaignAudienceIdSchema.make("synthetic-audience-1"),
    title: "Regular coworkers",
    summary: "Customers with a cowork reservation",
    singleLocale: undefined,
  },
  {
    id: campaignAudienceIdSchema.make("synthetic-audience-2"),
    title: "Meeting room bookers",
    summary: "Customers with a meeting room reservation",
    singleLocale: undefined,
  },
];

const initialFields: CampaignComposerFields = {
  ...newCampaignComposerFields,
  title: "Synthetic campaign",
};

const renderComposer = async (
  delivery: CampaignDelivery | undefined,
  locale: Locale = "en-US",
  {
    fields = initialFields,
    readOnly = false,
    automationTriggerKind,
    publishedEmails = [],
  }: {
    readonly fields?: CampaignComposerFields;
    readonly readOnly?: boolean;
    readonly automationTriggerKind?: AutomationTriggerKind | null;
    readonly publishedEmails?: readonly import("./campaign-composer").CampaignComposerPublishedEmail[];
  } = {}
) => {
  const { CampaignComposer } = await import("./campaign-composer");
  return render(
    <RouteLocaleProvider locale={locale}>
      <CampaignComposer
        adminInbox={null}
        audiences={audiences}
        campaign={
          delivery === undefined
            ? undefined
            : {
                id: campaignIdSchema.make("synthetic-campaign"),
                contentLocales: [],
                delivery,
                readOnly,
                automationTriggerKind,
              }
        }
        initialFields={fields}
        publishedEmails={publishedEmails}
        templates={[]}
      />
    </RouteLocaleProvider>
  );
};

type ComposerView = Awaited<ReturnType<typeof renderComposer>>;

const audienceLabel = (delivery: CampaignDelivery, locale: Locale) =>
  ({
    once: m.emailCampaignsComposerAudienceLabel,
    automated: m.emailAutomationsComposerAudienceLabel,
  })[delivery]({}, { locale });

/** Opens the audience select and returns the options it offers. */
const audienceOptions = async (
  view: ComposerView,
  delivery: CampaignDelivery,
  locale: Locale = "en-US"
) => {
  await act(async () => {
    fireEvent.keyDown(
      view.getByRole("combobox", { name: audienceLabel(delivery, locale) }),
      { key: "Enter" }
    );
  });
  return view.getAllByRole("option");
};

const noAudienceOption = (view: ComposerView, locale: Locale = "en-US") =>
  view.queryByRole("option", {
    name: m.emailCampaignsComposerAudienceNone({}, { locale }),
  });

test.each([
  ["en-US", "once"],
  ["cs-CZ", "once"],
  ["en-US", "automated"],
  ["cs-CZ", "automated"],
] as const)(
  "offers “No audience” in %s only for a one-off campaign (%s)",
  async (locale, delivery) => {
    const view = await renderComposer(delivery, locale);
    const options = await audienceOptions(view, delivery, locale);
    if (delivery === "once") {
      expect(options).toHaveLength(audiences.length + 1);
      expect(noAudienceOption(view, locale)).not.toBeNull();
    } else {
      expect(options).toHaveLength(audiences.length);
      expect(noAudienceOption(view, locale)).toBeNull();
    }
  }
);

test("drops “No audience” once a new campaign is made automated", async () => {
  const view = await renderComposer(undefined);
  expect(await audienceOptions(view, "once")).toHaveLength(
    audiences.length + 1
  );
  await act(async () => {
    fireEvent.keyDown(view.getByRole("listbox"), { key: "Escape" });
  });
  const automated = view
    .getAllByRole("radio")
    .find(
      (radio) =>
        radio.getAttribute("name") === "delivery" &&
        radio.getAttribute("value") === "automated"
    );
  if (!automated) throw new Error("no automated delivery choice");
  await act(async () => {
    fireEvent.click(automated);
  });
  expect(await audienceOptions(view, "automated")).toHaveLength(
    audiences.length
  );
  expect(noAudienceOption(view)).toBeNull();
});

test("keeps edits made while a save is in flight unsaved", async () => {
  operations.install();
  const view = await renderComposer("once");
  const title = view.getByRole("textbox", {
    name: m.emailCampaignsComposerTitleLabel({}, { locale: "en-US" }),
  });
  const composerForm = view.container.querySelector("#campaign-composer");
  if (!composerForm) throw new Error("no composer form");

  await act(async () => {
    fireEvent.change(title, { target: { value: "Saved title" } });
  });
  await act(async () => {
    fireEvent.submit(composerForm);
  });
  expect(operations.requests("updateCampaign")).toHaveLength(1);

  await act(async () => {
    fireEvent.change(title, { target: { value: "Edited during save" } });
  });
  operations.respond("updateCampaign", { _tag: "Success", output: {} });

  expect(title).toHaveProperty("value", "Edited during save");
  expect(
    view.getByRole("button", {
      name: m.emailCampaignsComposerSaveDraft({}, { locale: "en-US" }),
    })
  ).toHaveProperty("disabled", false);
});

test("a save after a failed one marks the fields it sent saved", async () => {
  operations.install();
  const view = await renderComposer("once");
  const title = view.getByRole("textbox", {
    name: m.emailCampaignsComposerTitleLabel({}, { locale: "en-US" }),
  });
  const saveDraft = () =>
    view.getByRole("button", {
      name: m.emailCampaignsComposerSaveDraft({}, { locale: "en-US" }),
    });
  const composerForm = view.container.querySelector("#campaign-composer");
  if (!composerForm) throw new Error("no composer form");

  await act(async () => {
    fireEvent.change(title, { target: { value: "Refused title" } });
  });
  await act(async () => {
    fireEvent.submit(composerForm);
  });
  operations.respond("updateCampaign", {
    _tag: "Failure",
    code: "campaign-not-editable",
    message: "Port message",
  });
  expect(saveDraft()).toHaveProperty("disabled", false);

  await act(async () => {
    fireEvent.change(title, { target: { value: "Saved title" } });
  });
  await act(async () => {
    fireEvent.submit(composerForm);
  });
  expect(operations.requests("updateCampaign")).toHaveLength(2);
  operations.respond("updateCampaign", { _tag: "Success", output: {} });

  expect(title).toHaveProperty("value", "Saved title");
  expect(saveDraft()).toHaveProperty("disabled", true);
});

test("holds the form while a new campaign is created and its page opens", async () => {
  operations.install();
  const view = await renderComposer(undefined);
  const held = () =>
    view.container.querySelector("#campaign-composer")?.hasAttribute("inert");
  const composerForm = view.container.querySelector("#campaign-composer");
  if (!composerForm) throw new Error("no composer form");
  await act(async () => {
    fireEvent.submit(composerForm);
  });
  expect(operations.requests("createCampaign")).toHaveLength(1);
  expect(held()).toBe(true);

  // The action stops executing before its success opens the new page.
  operations.respond("createCampaign", {
    _tag: "Success",
    output: { id: campaignIdSchema.make("synthetic-created") },
  });
  expect(held()).toBe(true);
  expect(
    view.getByRole("button", {
      name: m.emailCampaignsComposerCreateDraft({}, { locale: "en-US" }),
    })
  ).toHaveProperty("disabled", true);

  await act(async () => {
    fireEvent.submit(composerForm);
  });
  expect(operations.requests("createCampaign")).toHaveLength(1);
});

test("an archived automated campaign offers no save and holds its form", async () => {
  const view = await renderComposer("automated", "en-US", { readOnly: true });

  expect(
    view.container.querySelector("button[form='campaign-composer']")
  ).toBeNull();
  expect(
    view.container.querySelector("#campaign-composer")?.hasAttribute("inert")
  ).toBe(true);
});

test("a save in flight says it's saving and can't be submitted again", async () => {
  workspaceUseAction.mockImplementation(() => ({
    execute: mock(),
    isExecuting: true,
  }));
  const view = await renderComposer("once");

  expect(
    view.getByRole("button", {
      name: m.emailCampaignsComposerSaving({}, { locale: "en-US" }),
    })
  ).toHaveProperty("disabled", true);
});

test("each language tab shows whether its content is missing, incomplete, or ready", async () => {
  const locale = "en-US";
  const emptyLocale = newCampaignComposerFields.locales["en-US"];
  const tabStatus = (tab: HTMLElement) => ({
    required: within(tab).queryByText(
      m.emailCampaignsComposerLocaleRequired({}, { locale })
    ),
    optional: within(tab).queryByText(
      m.emailCampaignsComposerLocaleOptional({}, { locale })
    ),
    oneIssue: within(tab).queryByText(
      m.emailCampaignsComposerLocaleIssues({ count: 1 }, { locale })
    ),
    ready: within(tab).queryByLabelText(
      m.emailCampaignsComposerLocaleReady({}, { locale })
    ),
  });
  const shown = (status: ReturnType<typeof tabStatus>) =>
    Object.entries(status)
      .filter(([, element]) => element !== null)
      .map(([name]) => name);

  const empty = await renderComposer("once");
  expect(empty.getAllByRole("tab").map(tabStatus).map(shown)).toEqual([
    ["required"],
    ["optional"],
    ["optional"],
    ["optional"],
    ["optional"],
    ["optional"],
    ["optional"],
  ]);
  cleanup();

  const written = await renderComposer("once", locale, {
    fields: {
      ...initialFields,
      locales: {
        "cs-CZ": { ...emptyLocale, subject: "Synthetic subject" },
        "en-US": {
          ...emptyLocale,
          subject: "Synthetic subject",
          body: {
            type: "doc",
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: "Synthetic body" }],
              },
            ],
          },
        },
        "de-DE": emptyLocale,
        "uk-UA": emptyLocale,
        "sk-SK": emptyLocale,
        "vi-VN": emptyLocale,
        "hi-IN": emptyLocale,
      },
    },
  });
  expect(written.getAllByRole("tab").map(tabStatus).map(shown)).toEqual([
    ["oneIssue"],
    ["ready"],
    ["optional"],
    ["optional"],
    ["optional"],
    ["optional"],
    ["optional"],
  ]);
});

test("automated campaigns link compatible published emails, show Edit in library, and warn on trigger mismatch", async () => {
  const entryPackEmailId = EmailId.make("01900000-0000-7000-8000-000000000010");
  const unlimitedEmailId = EmailId.make("01900000-0000-7000-8000-000000000011");
  const publishedEmails = [
    {
      emailId: entryPackEmailId,
      title: "Entry pack reminder email",
      purpose: "marketing" as const,
      locales: ["cs-CZ", "en-US"] as const,
      compatibleWithOnce: false,
      compatibleWithAutomated: true,
      requiredTriggers: ["entry-pack-expiring"] as const,
    },
    {
      emailId: unlimitedEmailId,
      title: "Unlimited renewal email",
      purpose: "marketing" as const,
      locales: ["cs-CZ", "en-US"] as const,
      compatibleWithOnce: false,
      compatibleWithAutomated: true,
      requiredTriggers: ["unlimited-ending"] as const,
    },
  ];

  const matching = await renderComposer("automated", "en-US", {
    automationTriggerKind: "entry-pack-expiring",
    publishedEmails,
    fields: { ...initialFields, emailId: entryPackEmailId },
  });
  const editLink = matching.getByRole("link", {
    name: m.emailCampaignsComposerEditPublishedEmail({}, { locale: "en-US" }),
  });
  expect(editLink.getAttribute("href")).toContain(
    `/admin/email-campaigns/library/${entryPackEmailId}`
  );
  const mismatchMessage = m.emailCampaignsComposerPublishedEmailTriggerMismatch(
    {},
    { locale: "en-US" }
  );
  expect(matching.queryByText(mismatchMessage)).toBeNull();
  cleanup();

  const mismatched = await renderComposer("automated", "en-US", {
    automationTriggerKind: "entry-pack-expiring",
    publishedEmails,
    fields: { ...initialFields, emailId: unlimitedEmailId },
  });
  expect(mismatched.getByText(mismatchMessage).getAttribute("role")).toBe(
    "alert"
  );
});

test.each(["once", "automated"] as const)(
  "a %s campaign shows that its email was republished with another purpose",
  async (delivery) => {
    const emailId = EmailId.make("01900000-0000-7000-8000-000000000012");
    const mismatch = m.emailCampaignsComposerPublishedEmailPurposeMismatch(
      {},
      { locale: "en-US" }
    );
    const showing = async (purpose: "marketing" | "operational") => {
      const view = await renderComposer(delivery, "en-US", {
        publishedEmails: [
          { emailId, title: "Synthetic email", purpose, locales: ["cs-CZ"] },
        ],
        fields: { ...initialFields, purpose: "marketing", emailId },
      });
      const alert = view.queryByText(mismatch)?.getAttribute("role");
      cleanup();
      return alert;
    };

    expect(await showing("operational")).toBe("alert");
    expect(await showing("marketing")).toBeUndefined();
  }
);

test("choosing an email gives the campaign its purpose", async () => {
  const execute = mock();
  workspaceUseAction.mockImplementation(() => ({
    execute,
    isExecuting: false,
  }));
  const emailId = EmailId.make("01900000-0000-7000-8000-000000000013");
  const view = await renderComposer("once", "en-US", {
    publishedEmails: [
      { emailId, title: "Offer", purpose: "marketing", locales: ["cs-CZ"] },
    ],
    fields: { ...initialFields, purpose: "operational" },
  });
  await act(async () => {
    fireEvent.keyDown(
      view.getByRole("combobox", {
        name: m.emailCampaignsComposerPublishedEmailLabel(
          {},
          { locale: "en-US" }
        ),
      }),
      { key: "Enter" }
    );
  });
  await act(async () => {
    fireEvent.keyDown(view.getByRole("option", { name: /Offer/ }), {
      key: "Enter",
    });
  });
  const form = view.container.querySelector("#campaign-composer");
  if (!form) throw new Error("Missing composer form");
  await act(async () => {
    fireEvent.submit(form);
  });

  expect(execute).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ emailId, purpose: "marketing" }),
    })
  );
});

/** Saves a campaign linked to a written email, whose text its fields hold. */
const saveMovedCampaign = async (unlink: boolean) => {
  operations.install();
  const emailId = EmailId.make("01900000-0000-7000-8000-000000000014");
  const view = await renderComposer("once", "en-US", {
    publishedEmails: [
      { emailId, title: "News", purpose: "marketing", locales: ["cs-CZ"] },
    ],
    fields: {
      ...initialFields,
      emailId,
      locales: {
        ...initialFields.locales,
        "cs-CZ": {
          ...initialFields.locales["cs-CZ"],
          subject: "Synthetic subject",
        },
      },
    },
  });
  await act(async () => {
    fireEvent.change(
      view.getByRole("textbox", {
        name: m.emailCampaignsComposerTitleLabel({}, { locale: "en-US" }),
      }),
      { target: { value: "Renamed" } }
    );
  });
  if (unlink) {
    await act(async () => {
      fireEvent.keyDown(
        view.getByRole("combobox", {
          name: m.emailCampaignsComposerPublishedEmailLabel(
            {},
            { locale: "en-US" }
          ),
        }),
        { key: "Enter" }
      );
    });
    const [writeInCampaign] = view.getAllByRole("option");
    if (!writeInCampaign) throw new Error("no option without an email");
    await act(async () => {
      fireEvent.keyDown(writeInCampaign, { key: "Enter" });
    });
  }
  const form = view.container.querySelector("#campaign-composer");
  if (!form) throw new Error("no composer form");
  await act(async () => {
    fireEvent.submit(form);
  });
  const requests = operations.requests("updateCampaign");
  expect(requests).toHaveLength(1);
  return { emailId, input: requests[0]?.input };
};

test("saving a campaign linked to a library email never sends that email's text", async () => {
  const { emailId, input } = await saveMovedCampaign(false);
  expect(input).toMatchObject({ emailId, title: "Renamed" });
  expect(input).not.toHaveProperty("content");
});

test("unlinking a library email starts the campaign's own text from it", async () => {
  const { input } = await saveMovedCampaign(true);
  expect(input).toMatchObject({
    emailId: null,
    content: { "cs-CZ": { subject: "Synthetic subject" } },
  });
});

const submitComposer = async (view: ComposerView) => {
  const form = view.container.querySelector("#campaign-composer");
  if (!form) throw new Error("no composer form");
  await act(async () => {
    fireEvent.submit(form);
  });
};

const retitle = (view: ComposerView, title: string) =>
  act(async () => {
    fireEvent.change(
      view.getByRole("textbox", {
        name: m.emailCampaignsComposerTitleLabel({}, { locale: "en-US" }),
      }),
      { target: { value: title } }
    );
  });

const offeredEmail = {
  emailId: EmailId.make("01900000-0000-7000-8000-000000000015"),
  title: "Synthetic library email",
  purpose: "marketing",
  locales: ["cs-CZ"],
} as const;

test.each([undefined, "once", "automated"] as const)(
  "a campaign with its own text saves while the library offers emails (%s)",
  async (delivery) => {
    operations.install();
    const view = await renderComposer(delivery, "en-US", {
      publishedEmails: [offeredEmail],
    });
    await retitle(view, "Renamed");
    await submitComposer(view);
    const requests = operations.requests(
      delivery ? "updateCampaign" : "createCampaign"
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.input).not.toHaveProperty("emailId");
  }
);

test("a refused save says so even when no shown field has the error", async () => {
  operations.install();
  const view = await renderComposer("once", "en-US", {
    // The template field shows no message of its own.
    // @ts-expect-error A template key the form doesn't accept.
    fields: { ...initialFields, templateKey: "retired" },
  });
  const refusal = m.emailCampaignsComposerSaveCheckFields(
    {},
    { locale: "en-US" }
  );
  expect(view.queryByText(refusal)).toBeNull();
  await submitComposer(view);
  expect(operations.requests("updateCampaign")).toHaveLength(0);
  expect(view.getByText(refusal).getAttribute("role")).toBe("alert");
});
