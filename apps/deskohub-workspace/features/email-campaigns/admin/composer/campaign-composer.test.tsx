import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { mapSupportedLocales } from "@deskohub/i18n/locale-registry";
import {
  AdministrationCampaignUpdateInput,
  type AutomationTriggerKind,
  EmailId,
} from "@deskohub/workspace-admin-api";
import type { Editor } from "@tiptap/core";
import { Schema } from "effect";
import { m } from "@/features/administration/i18n";
import type { Locale } from "@/features/i18n";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { workspaceUseAction } from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import type { CampaignPurpose } from "../../body/campaign-content";
import {
  campaignAudienceIdSchema,
  campaignIdSchema,
} from "../../campaign-identifiers";
import type { CampaignDelivery } from "../../campaign-states";
import type { AudienceOption } from "../audiences/audience-page-data.server";
import {
  type CampaignComposerFields,
  type CampaignComposerLocaleFields,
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
  {
    id: campaignAudienceIdSchema.make("synthetic-audience-3"),
    title: "Czech coworkers",
    summary: "Customers who read Czech",
    singleLocale: "cs-CZ",
  },
];

const initialFields: CampaignComposerFields = {
  ...newCampaignComposerFields,
  title: "Synthetic campaign",
};

const composerElement = async (
  delivery: CampaignDelivery | undefined,
  locale: Locale = "en-US",
  {
    allowSending,
    fields = initialFields,
    readOnly = false,
    automationTriggerKind,
    publishedEmails = [],
  }: {
    readonly allowSending?: boolean;
    readonly fields?: CampaignComposerFields;
    readonly readOnly?: boolean;
    readonly automationTriggerKind?: AutomationTriggerKind | null;
    readonly publishedEmails?: readonly import("./campaign-composer").CampaignComposerPublishedEmail[];
  } = {}
) => {
  const { CampaignComposer } = await import("./campaign-composer");
  return (
    <RouteLocaleProvider locale={locale}>
      <CampaignComposer
        adminInbox={null}
        allowSending={allowSending}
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

const renderComposer = async (...input: Parameters<typeof composerElement>) =>
  render(await composerElement(...input));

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
  const service = view.container.querySelector(
    'input[name="purpose"][value="operational"]'
  );
  if (!service) throw new Error("no service choice");

  await act(async () => {
    fireEvent.change(title, { target: { value: "Saved title" } });
  });
  await act(async () => {
    fireEvent.submit(composerForm);
  });
  expect(operations.requests("updateCampaign")).toHaveLength(1);

  await act(async () => {
    fireEvent.change(title, { target: { value: "Edited during save" } });
    fireEvent.click(service);
  });
  operations.respond("updateCampaign", { _tag: "Success", output: {} });

  expect(title).toHaveProperty("value", "Edited during save");
  expect(service).toHaveProperty("checked", true);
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

test.each(["en-US", "cs-CZ"] as const)(
  "keeps the automated email save control without activation instructions on an installed site in %s",
  async (locale) => {
    const view = await renderComposer("automated", locale, {
      allowSending: false,
    });
    expect(
      view.getByRole("button", {
        name: m.emailAutomationsEmailSave({}, { locale }),
      })
    ).toBeTruthy();
    expect(
      view.queryByText(
        m.emailAutomationsEmailUnpublishedNote({}, { locale })
      ) === null
    ).toBe(true);
  }
);

test("explains ordinary automated email publication without changing the saved draft", async () => {
  const view = await renderComposer("automated", "en-US");
  expect(
    view.queryByText(
      m.emailAutomationsEmailUnpublishedNote({}, { locale: "en-US" })
    ) !== null
  ).toBe(true);
});

test("hides test-send and send controls when allowSending is false while keeping recipient preview, save, and delete", async () => {
  operations.install();
  const locale: Locale = "en-US";
  const view = await renderComposer("once", locale, { allowSending: false });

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
  expect(
    view
      .getByRole("link", {
        name: m.emailCampaignsSendPreviewRecipients({}, { locale }),
      })
      .getAttribute("href")
  ).toBe(`/${locale}/admin/email-campaigns/synthetic-campaign/recipients`);
  expect(
    view.getByRole("button", {
      name: m.emailCampaignsDraftDelete({}, { locale }),
    })
  ).toBeTruthy();

  await retitle(view, "Updated draft without send controls");
  await submitComposer(view);
  expect(operations.requests("updateCampaign")).toHaveLength(1);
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

/** Picks a library email by its title, or the campaign's own text. */
const pickEmail = async (view: ComposerView, title: string | undefined) => {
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
  const [ownText, ...emails] = view.getAllByRole("option");
  const option = title
    ? emails.find(({ textContent }) => textContent?.includes(title))
    : ownText;
  if (!option) throw new Error("no such option");
  await act(async () => {
    fireEvent.keyDown(option, { key: "Enter" });
  });
};

const libraryEmails = {
  offer: {
    emailId: EmailId.make("01900000-0000-7000-8000-000000000016"),
    title: "Synthetic offer",
    purpose: "marketing",
    locales: ["cs-CZ"],
  },
  news: {
    emailId: EmailId.make("01900000-0000-7000-8000-000000000019"),
    title: "Synthetic news",
    purpose: "marketing",
    locales: ["cs-CZ"],
  },
  notice: {
    emailId: EmailId.make("01900000-0000-7000-8000-000000000017"),
    title: "Synthetic notice",
    purpose: "operational",
    locales: ["cs-CZ"],
  },
  reminder: {
    emailId: EmailId.make("01900000-0000-7000-8000-000000000018"),
    title: "Synthetic reminder",
    purpose: "operational",
    locales: ["cs-CZ"],
  },
} as const;

/** A saved campaign's fields as the server reads them, holding `subject`. */
const savedFields = (
  subject: string,
  { emailId, purpose }: Pick<CampaignComposerFields, "emailId" | "purpose">
): CampaignComposerFields => ({
  ...initialFields,
  purpose,
  ...(emailId && { emailId }),
  locales: {
    ...initialFields.locales,
    "cs-CZ": { ...initialFields.locales["cs-CZ"], subject },
  },
});

/** Whether there's nothing to save. */
const saveDraftDisabled = (view: ComposerView) =>
  view
    .getByRole("button", {
      name: m.emailCampaignsComposerSaveDraft({}, { locale: "en-US" }),
    })
    .hasAttribute("disabled");

const lastUpdate = () => operations.requests("updateCampaign").at(-1)?.input;

describe("going back to the campaign's own text", () => {
  test.each([
    { own: "marketing", picked: ["notice"] },
    { own: "operational", picked: ["offer"] },
    { own: "marketing", picked: ["notice", "offer", "reminder"] },
  ] as const)(
    "restores the $own purpose the text had before $picked",
    async ({ own, picked }) => {
      operations.install();
      const view = await renderComposer("once", "en-US", {
        fields: savedFields("Own text", { purpose: own }),
        publishedEmails: Object.values(libraryEmails),
      });
      for (const email of picked)
        await pickEmail(view, libraryEmails[email].title);
      await pickEmail(view, undefined);
      await submitComposer(view);
      expect(lastUpdate()).toMatchObject({
        purpose: own,
        content: { "cs-CZ": { subject: "Own text" } },
      });
    }
  );

  test("keeps the campaign's purpose when its email was republished with another one", async () => {
    operations.install();
    const { emailId } = libraryEmails.notice;
    const view = await renderComposer("once", "en-US", {
      // The campaign was linked while the email was still marketing.
      fields: savedFields("Last text", { emailId, purpose: "marketing" }),
      publishedEmails: Object.values(libraryEmails),
    });
    await pickEmail(view, undefined);
    await submitComposer(view);
    expect(lastUpdate()).toMatchObject({
      emailId: null,
      purpose: "marketing",
      content: { "cs-CZ": { subject: "Last text" } },
    });
  });

  /** Links the notice to a campaign linked to the offer, and saves it. */
  const switchEmails = async () => {
    operations.install();
    const publishedEmails = Object.values(libraryEmails);
    const view = await renderComposer("once", "en-US", {
      fields: savedFields("Offer text", libraryEmails.offer),
      publishedEmails,
    });
    await pickEmail(view, libraryEmails.notice.title);
    await submitComposer(view);
    operations.respond("updateCampaign", { _tag: "Success", output: {} });
    return {
      view,
      /** The page's refresh after the save brings what the server holds. */
      refresh: async () => {
        view.rerender(
          await composerElement("once", "en-US", {
            fields: savedFields("Notice text", libraryEmails.notice),
            publishedEmails,
          })
        );
      },
    };
  };

  test("starts from the email saved last, not the one the page opened with", async () => {
    const { view, refresh } = await switchEmails();
    await refresh();
    expect(saveDraftDisabled(view)).toBe(true);
    await pickEmail(view, undefined);
    await submitComposer(view);
    expect(lastUpdate()).toMatchObject({
      emailId: null,
      purpose: "operational",
      content: { "cs-CZ": { subject: "Notice text" } },
    });
  });

  test("the email can't change while a save finishes", async () => {
    operations.install();
    const view = await renderComposer("once", "en-US", {
      fields: savedFields("Offer text", libraryEmails.offer),
      publishedEmails: Object.values(libraryEmails),
    });
    const picker = () =>
      view.getByRole("combobox", {
        name: m.emailCampaignsComposerPublishedEmailLabel(
          {},
          { locale: "en-US" }
        ),
      });
    await pickEmail(view, libraryEmails.notice.title);
    await submitComposer(view);
    expect(picker()).toHaveProperty("disabled", true);
    await act(async () => {
      operations.respond("updateCampaign", { _tag: "Success", output: {} });
    });
    expect(picker()).toHaveProperty("disabled", false);
  });

  test("keeps unsaved text when an email is picked and dropped again", async () => {
    const { view, refresh } = await switchEmails();
    await refresh();
    await pickEmail(view, undefined);
    const [subject] = view.getAllByRole("textbox", {
      name: m.emailCampaignsComposerSubjectLabel({}, { locale: "en-US" }),
    });
    if (!subject) throw new Error("no subject field");
    await act(async () => {
      fireEvent.change(subject, { target: { value: "Just written" } });
    });
    await pickEmail(view, libraryEmails.offer.title);
    await pickEmail(view, undefined);
    await submitComposer(view);
    expect(lastUpdate()).toMatchObject({
      emailId: null,
      purpose: "operational",
      content: { "cs-CZ": { subject: "Just written" } },
    });
  });

  /** One thing an administrator does in the composer. */
  type Step =
    | { readonly pick: keyof typeof libraryEmails | "own" }
    | { readonly purpose: CampaignPurpose }
    /** Writes over the subject, in every language that has one by default. */
    | { readonly subject: string; readonly only?: Locale }
    | { readonly footerReason: string; readonly only: Locale }
    | { readonly audience: "everyone" | "Czech readers" }
    | "edit the body and undo it"
    | "save"
    | "fail to save"
    | "reopen";

  /** A text as `dhw` stores it: without the attributes the editor adds. */
  const storedText = (subject: string): CampaignComposerLocaleFields => ({
    subject,
    preheader: "",
    operationalReason: "",
    body: {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: `Body of ${subject}`,
              marks: [{ type: "link", attrs: { href: "https://example.com" } }],
            },
          ],
        },
      ],
    },
  });
  /** What the server holds for a campaign with a Czech and an English text. */
  const storedFields = (
    name: string,
    { emailId, purpose }: Pick<CampaignComposerFields, "emailId" | "purpose">
  ): CampaignComposerFields => ({
    ...initialFields,
    purpose,
    ...(emailId && { emailId }),
    locales: {
      ...initialFields.locales,
      "cs-CZ": storedText(name),
      "en-US": storedText(`${name} in English`),
    },
  });
  const linkedTo = (email: keyof typeof libraryEmails) =>
    storedFields(email, libraryEmails[email]);

  const libraryEmailNames = ["offer", "news", "notice", "reminder"] as const;

  const purposeChoice = (view: ComposerView, purpose: CampaignPurpose) => {
    const choice = view.container.querySelector<HTMLInputElement>(
      `input[name="purpose"][value="${purpose}"]`
    );
    if (!choice) throw new Error("no such purpose");
    return choice;
  };
  const shownPurpose = (view: ComposerView) =>
    (["marketing", "operational"] as const).find(
      (purpose) => purposeChoice(view, purpose).checked
    );

  /** Does `steps` in a composer whose saves reach a server of its own. */
  const walk = async (
    opened: CampaignComposerFields,
    steps: readonly Step[]
  ) => {
    operations.install();
    let stored = opened;
    const element = () =>
      composerElement("once", "en-US", {
        fields: stored,
        publishedEmails: Object.values(libraryEmails),
      });
    let view = render(await element());
    const submit = async () => {
      const sent = operations.requests("updateCampaign").length;
      await submitComposer(view);
      expect(operations.requests("updateCampaign")).toHaveLength(sent + 1);
      return Schema.decodeUnknownSync(AdministrationCampaignUpdateInput)(
        lastUpdate()
      );
    };
    const save = async () => {
      const { audienceId, content, emailId, purpose } = await submit();
      const linked = libraryEmailNames.find(
        (name) => libraryEmails[name].emailId === emailId
      );
      stored = {
        ...initialFields,
        ...(linked
          ? linkedTo(linked)
          : {
              purpose: purpose ?? stored.purpose,
              locales: mapSupportedLocales((locale) => {
                const text = content?.[locale];
                return text && "bodyDocument" in text && text.bodyDocument
                  ? {
                      subject: text.subject ?? "",
                      preheader: text.preheader ?? "",
                      operationalReason: text.operationalReason ?? "",
                      body: text.bodyDocument.doc,
                    }
                  : initialFields.locales[locale];
              }),
            }),
        audienceId: audienceId ?? "",
      };
      operations.respond("updateCampaign", { _tag: "Success", output: {} });
      view.rerender(await element());
    };
    const write = async (
      locale: Locale,
      value: string,
      field: "subject" | "operationalReason" = "subject"
    ) => {
      const input = view.container.querySelector(
        `input[name="locales.${locale}.${field}"]`
      );
      if (!input) throw new Error(`no ${field} field`);
      await act(async () => {
        fireEvent.change(input, { target: { value } });
      });
    };
    const perform = async (step: Step) => {
      if (step === "save") await save();
      else if (step === "fail to save") {
        await submit();
        operations.respond("updateCampaign", {
          _tag: "Failure",
          code: "service-unavailable",
          message: "Synthetic failure",
        });
      } else if (step === "reopen") {
        cleanup();
        view = render(await element());
      } else if (step === "edit the body and undo it") {
        const { editor } =
          view.container.querySelector<HTMLElement & { editor?: Editor }>(
            ".ProseMirror"
          ) ?? {};
        if (!editor) throw new Error("no body editor");
        act(() => {
          editor.commands.insertContent("x");
          editor.commands.undo();
        });
      } else if ("pick" in step) {
        await pickEmail(
          view,
          step.pick === "own" ? undefined : libraryEmails[step.pick].title
        );
      } else if ("audience" in step) {
        const title = {
          everyone: "Regular coworkers",
          "Czech readers": "Czech coworkers",
        }[step.audience];
        const option = (await audienceOptions(view, "once")).find(
          ({ textContent }) => textContent === title
        );
        if (!option) throw new Error("no such audience");
        await act(async () => {
          fireEvent.keyDown(option, { key: "Enter" });
        });
      } else if ("purpose" in step) {
        const choice = purposeChoice(view, step.purpose);
        await act(async () => {
          fireEvent.click(choice);
        });
      } else if ("footerReason" in step)
        await write(step.only, step.footerReason, "operationalReason");
      else if (step.only) await write(step.only, step.subject);
      else {
        await write("cs-CZ", step.subject);
        await write("en-US", `${step.subject} in English`);
      }
    };
    for (const step of steps) await perform(step);
    const shown = shownPurpose(view);
    await save();
    expect(stored.emailId).toBeUndefined();
    // What the form showed is what was saved.
    expect(stored.purpose).toBe(requireValue(shown));
    return {
      purpose: stored.purpose,
      subject: stored.locales["cs-CZ"].subject,
      english: stored.locales["en-US"].subject,
    };
  };

  const ownText = storedFields("Own text", { purpose: "marketing" });
  const service = { purpose: "operational" } as const;
  const marketing = { purpose: "marketing" } as const;
  const write = { subject: "Just written" } as const;
  const own = { pick: "own" } as const;
  const offer = { pick: "offer" } as const;
  const news = { pick: "news" } as const;
  const notice = { pick: "notice" } as const;
  const czechReaders = { audience: "Czech readers" } as const;
  const everyone = { audience: "everyone" } as const;

  const undo = [
    { subject: "offer", only: "cs-CZ" },
    { subject: "offer in English", only: "en-US" },
  ] as const;

  test.each<[string, readonly Step[]]>([
    ["an email replaces it", [own, write, "save", service, offer, "save", own]],
    [
      "another email replaces it",
      [own, write, "save", service, news, "save", own],
    ],
    [
      "the page was reopened and an email replaces it",
      [own, write, "save", "reopen", service, offer, "save", own],
    ],
    [
      "a service choice was undone with the text before saving",
      [own, write, service, ...undo, "save", write],
    ],
    [
      "a service choice was undone in one language before saving",
      [own, write, service, undo[1], "save", offer, own, write],
    ],
  ])(
    "an email's text rewritten and saved as marketing stays marketing after %s",
    async (_order, steps) => {
      expect(await walk(linkedTo("offer"), steps)).toEqual({
        purpose: "marketing",
        subject: "Just written",
        english: "Just written in English",
      });
    }
  );

  test("a footer reason in a language the email doesn't have leaves the purpose free", async () => {
    const czechOffer = linkedTo("offer");
    const opened = {
      ...czechOffer,
      locales: {
        ...czechOffer.locales,
        "en-US": initialFields.locales["en-US"],
      },
    };
    expect(
      await walk(opened, [
        own,
        { ...write, only: "cs-CZ" },
        service,
        { footerReason: "You booked a desk", only: "en-US" },
      ])
    ).toMatchObject({ purpose: "operational", subject: "Just written" });
  });

  test.each<[string, CampaignComposerFields, readonly Step[]]>([
    ["choosing a purpose", linkedTo("offer"), [own, service]],
    [
      "saving another email after hiding a language",
      linkedTo("offer"),
      [own, czechReaders, "save", service, news, "save", own],
    ],
    [
      "saving another email twice",
      linkedTo("offer"),
      [own, "save", news, "save", own, service, news, "save", own],
    ],
    [
      "editing only a hidden language",
      linkedTo("offer"),
      [own, { ...write, only: "en-US" }, service, czechReaders],
    ],
    [
      "editing only one of its languages",
      linkedTo("offer"),
      [own, { ...write, only: "cs-CZ" }, service],
    ],
    [
      "undoing what was written",
      linkedTo("offer"),
      [own, write, service, ...undo],
    ],
    [
      "picking it again and saving",
      linkedTo("offer"),
      [own, service, offer, "save", own],
    ],
    [
      "saving a service email in between",
      linkedTo("offer"),
      [own, service, notice, "save", offer, "save", own],
    ],
    [
      "switching twice and saving",
      linkedTo("offer"),
      [own, service, notice, offer, "save", own],
    ],
    [
      "going back and forth twice",
      linkedTo("offer"),
      [own, service, offer, "save", own, service, offer, "save", own],
    ],
    [
      "undoing an edit",
      linkedTo("offer"),
      [own, service, "edit the body and undo it", offer, "save", own],
    ],
    [
      "a purpose was chosen for no text",
      initialFields,
      [service, offer, "save", own],
    ],
    [
      "reopening the campaign",
      linkedTo("offer"),
      [own, service, notice, "save", "reopen", offer, "save", own],
    ],
  ])(
    "a marketing email's text stays marketing after %s",
    async (_order, opened, steps) => {
      expect(await walk(opened, steps)).toHaveProperty("purpose", "marketing");
    }
  );

  test.each<[string, readonly Step[]]>([
    ["once", [service, offer, "save", own]],
    ["twice", [offer, "save", own, service, offer, "save", own]],
    [
      "after hiding a language",
      [czechReaders, "save", service, offer, "save", own],
    ],
  ])(
    "the campaign's saved text keeps the purpose it was saved with when an email replaces it %s",
    async (_times, steps) => {
      expect(await walk(ownText, steps)).toMatchObject({
        purpose: "marketing",
        subject: "Own text",
      });
    }
  );

  test("the campaign's own text takes the purpose chosen for it", async () => {
    expect(await walk(ownText, [service])).toMatchObject({
      purpose: "operational",
      subject: "Own text",
    });
  });

  test("a service text saved as marketing comes back as marketing", async () => {
    expect(
      await walk(storedFields("Own text", { purpose: "operational" }), [
        marketing,
        "save",
        notice,
        "save",
        own,
      ])
    ).toMatchObject({ purpose: "marketing", subject: "Own text" });
  });

  test.each<[string, CampaignComposerFields, readonly Step[], CampaignPurpose]>(
    [
      ["saving an email", ownText, [write, notice, "save", own], "marketing"],
      [
        "saving two emails",
        ownText,
        [write, notice, "save", offer, "save", own],
        "marketing",
      ],
      [
        "saving it and then an email",
        ownText,
        [write, "save", notice, "save", own],
        "marketing",
      ],
      [
        "going back twice",
        ownText,
        [write, notice, "save", own, offer, "save", own],
        "marketing",
      ],
      [
        "saving each email twice",
        ownText,
        [write, notice, "save", "save", offer, "save", "save", own],
        "marketing",
      ],
      [
        "a save that failed",
        ownText,
        [write, notice, "fail to save", own],
        "marketing",
      ],
      [
        "a purpose chosen for it",
        linkedTo("offer"),
        [own, write, service, offer, "save", own],
        "operational",
      ],
      [
        "hiding a language",
        ownText,
        [write, czechReaders, "save", notice, "save", own, everyone],
        "marketing",
      ],
    ]
  )(
    "text written in the campaign survives %s, with its purpose",
    async (_order, opened, steps, purpose) => {
      expect(await walk(opened, steps)).toEqual({
        purpose,
        subject: "Just written",
        english: "Just written in English",
      });
    }
  );
});
