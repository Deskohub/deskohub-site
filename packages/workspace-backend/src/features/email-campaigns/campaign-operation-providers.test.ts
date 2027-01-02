import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Layer, type Schema } from "effect";
import { withAmbientEnv } from "../../shared/preview-runtime.test-utils";
import {
  audience,
  campaign,
  campaignApi,
  campaignDotypos,
  customerId,
  hostsWithoutDotypos,
  installedHost,
  ordinaryProviderSettings,
  recipientEmail,
  sendingSettings,
} from "./campaign-operation-providers.test-utils";

type Requests = { readonly mock: { readonly calls: readonly unknown[][] } };

let requests: Requests & { readonly mockRestore: () => void };
beforeEach(() => {
  requests = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => Response.json({ error: "synthetic" }, { status: 401 }),
      { preconnect: globalThis.fetch.preconnect }
    )
  );
});
afterEach(() => requests.mockRestore());

const providerKey = /^(DOTYPOS|GOOGLE_|EMAIL_API|POSTHOG|WORKSPACE_TASKS)/;

const text = (subject: string) => ({
  subject,
  preheader: "",
  bodyMarkdown: "Synthetic body",
});

/** Operations that only read and write the preview's own database. */
const databaseOperations: Readonly<
  Record<string, { readonly input?: Schema.Json; readonly output: unknown }>
> = {
  listCampaignTemplates: { output: [{ key: "workspace" }] },
  previewCampaignTemplate: {
    input: {
      templateKey: "workspace",
      preview: {
        _tag: "Content",
        purpose: "marketing",
        locale: "en-US",
        content: text("Synthetic subject"),
      },
    },
    output: { subject: "Synthetic subject" },
  },
  listCampaignAudiences: { output: [{ id: audience.id }] },
  getCampaignAudience: {
    input: { audienceId: audience.id },
    output: { id: audience.id },
  },
  createCampaignAudience: {
    input: {
      requestId: "0199a6f0-0000-4000-8000-0000000000a1",
      audience: { title: audience.title, filter: audience.filter },
    },
    output: { id: audience.id },
  },
  updateCampaignAudience: {
    input: { audienceId: audience.id, title: audience.title },
    output: { id: audience.id },
  },
  listCampaigns: { output: [{ id: campaign.id }] },
  getCampaign: {
    input: { campaignId: campaign.id },
    output: { id: campaign.id },
  },
  getCampaignEditorContent: {
    input: { campaignId: campaign.id },
    output: { id: campaign.id },
  },
  createCampaign: {
    input: {
      requestId: "0199a6f0-0000-4000-8000-0000000000a2",
      campaign: {
        title: campaign.title,
        purpose: "marketing",
        templateKey: "workspace",
        audienceId: audience.id,
        content: { "en-US": text("Synthetic subject") },
      },
    },
    output: { id: campaign.id },
  },
  listAutomationRuns: {
    input: { campaignId: campaign.id },
    output: {
      runs: [{ customerId, customerProfileStatus: "unavailable" }],
    },
  },
  getAutomationRunStats: {
    input: { campaignId: campaign.id },
    output: { campaignId: campaign.id },
  },
  getCampaignSettings: { output: { testSendInbox: expect.any(String) } },
};

test("an installed preview with only its database serves every database operation", async () => {
  const { harness } = campaignDotypos();
  for (const [name, host] of Object.entries(
    hostsWithoutDotypos(harness.dotypos)
  )) {
    const api = await campaignApi(host);
    await withAmbientEnv(ordinaryProviderSettings, async () => {
      expect({
        name,
        emails: await api.call((client) =>
          client["AdminCampaigns.listPublishedEmails"]()
        ),
      }).toMatchObject({ name, emails: { success: [] } });
      for (const [operation, { input, output }] of Object.entries(
        databaseOperations
      )) {
        expect({
          name,
          operation,
          answer: await api.run(operation, input),
        }).toMatchObject({
          name,
          operation,
          answer: { success: { _tag: "Success", output } },
        });
      }
    });
    expect(
      [...api.observedConfigKeys].filter((key) => providerKey.test(key))
    ).toEqual([]);
  }
  expect(harness.builds).toEqual({
    dotypos: 0,
    calendarResources: 0,
    calendar: 0,
  });
  expect(requests.mock.calls).toEqual([]);
});

test("a preview without a verified Dotypos capability refuses customer operations and never falls back", async () => {
  const { harness } = campaignDotypos();
  for (const [name, host] of Object.entries(
    hostsWithoutDotypos(harness.dotypos)
  )) {
    const api = await campaignApi(host);
    await withAmbientEnv(ordinaryProviderSettings, async () => {
      expect({
        name,
        groups: await api.call((client) =>
          client["AdminCampaigns.listDiscountGroups"]()
        ),
      }).toMatchObject({
        name,
        groups: { failure: { _tag: "AdminCampaignsUnavailable" } },
      });
      for (const [operation, input] of [
        ["previewCampaignRecipients", { campaignId: campaign.id }],
        ["dryRunAutomation", { campaignId: campaign.id }],
        ["countCampaignAudienceRecipients", { filter: audience.filter }],
      ] as const) {
        expect({
          name,
          operation,
          answer: await api.run(operation, input),
        }).toMatchObject({
          name,
          operation,
          answer: {
            success: {
              _tag: "Failure",
              error: { _tag: "OperationUnavailable" },
            },
          },
        });
      }
    });
    expect(
      [...api.observedConfigKeys].filter((key) => providerKey.test(key))
    ).toEqual([]);
  }
  expect(harness.builds.dotypos).toBe(0);
  expect(requests.mock.calls).toEqual([]);
});

test("a verified Dotypos capability alone serves discount groups, recipient counts and previews", async () => {
  const { customers } = campaignDotypos();
  const api = await campaignApi(installedHost({ dotypos: customers }));

  await withAmbientEnv(ordinaryProviderSettings, async () => {
    expect(
      await api.call((client) => client["AdminCampaigns.listDiscountGroups"]())
    ).toMatchObject({ success: [{ id: "10", name: "Members" }] });
    expect(
      await api.run("countCampaignAudienceRecipients", {
        filter: audience.filter,
      })
    ).toMatchObject({
      success: {
        _tag: "Success",
        output: { totalRecipients: 1, marketingRecipients: 0 },
      },
    });
    expect(
      await api.run("previewCampaignRecipients", { campaignId: campaign.id })
    ).toMatchObject({
      success: {
        _tag: "Success",
        output: {
          recipients: [{ customerId, email: recipientEmail }],
          exclusions: [],
          duplicates: [],
        },
      },
    });
    expect(
      await api.run("listAutomationRuns", { campaignId: campaign.id })
    ).toMatchObject({
      success: {
        _tag: "Success",
        output: {
          runs: [
            {
              customerId,
              customerEmail: recipientEmail,
              customerProfileStatus: "found",
            },
          ],
        },
      },
    });
  });
  expect(requests.mock.calls).toEqual([]);
});

test("discount groups need neither the database's campaigns nor their operations", async () => {
  const { customers } = campaignDotypos();
  const api = await campaignApi(installedHost({ dotypos: customers }));
  await api.call((client) => client["AdminCampaigns.listDiscountGroups"]());
  expect(
    api.database.statements.filter(({ sql }) => sql.includes("campaign"))
  ).toEqual([]);
});

test("an installed preview refuses delivery and automation execution before writing, even with Dotypos", async () => {
  const { customers } = campaignDotypos();
  const api = await campaignApi(installedHost({ dotypos: customers }));
  const restricted: readonly (readonly [string, Schema.Json])[] = [
    ["dryRunAutomation", { campaignId: campaign.id }],
    ["testSendCampaign", { campaignId: campaign.id, recipients: [] }],
    ["sendCampaign", { campaignId: campaign.id, confirmationCode: "ABCD2345" }],
    ["retryCampaign", { campaignId: campaign.id, includeUnconfirmed: false }],
    ["activateAutomation", { campaignId: campaign.id, previewId: campaign.id }],
    ["pauseAutomation", { campaignId: campaign.id }],
    ["resumeAutomation", { campaignId: campaign.id }],
    ["archiveAutomation", { campaignId: campaign.id }],
  ];
  for (const [operation, input] of restricted) {
    const answer = await api.run(operation, input);
    expect({ operation, answer }).toMatchObject({
      operation,
      answer: {
        success: {
          _tag: "Failure",
          error: {
            _tag: "OperationUnavailable",
            code: "preview-operation-unavailable",
          },
        },
      },
    });
  }
  expect(
    api.database.statements.filter(({ sql }) => sql.includes("email_campaign"))
  ).toEqual([]);
  expect(requests.mock.calls).toEqual([]);
});

test("an account without the administrator grant reaches no campaign on a preview", async () => {
  const { harness } = campaignDotypos();
  const api = await campaignApi(installedHost({ dotypos: harness.dotypos }), {
    administrator: false,
  });
  const answers = [
    await api.run("listCampaigns"),
    await api.run("countCampaignAudienceRecipients", {
      filter: audience.filter,
    }),
    await api.run("dryRunAutomation", { campaignId: campaign.id }),
    await api.call((client) => client["AdminCampaigns.listPublishedEmails"]()),
    await api.call((client) => client["AdminCampaigns.listDiscountGroups"]()),
  ];
  for (const answer of answers)
    expect(answer).toMatchObject({ failure: { _tag: "CallerForbidden" } });
  expect(
    api.database.statements.filter(({ sql }) => sql.includes("email"))
  ).toEqual([]);
  expect(harness.builds.dotypos).toBe(0);
});

test("an ordinary host reads its database without provider settings and refuses customer operations", async () => {
  const api = await campaignApi({ layer: Layer.empty, settings: {} });

  expect(await api.run("listCampaigns")).toMatchObject({
    success: { _tag: "Success", output: [{ id: campaign.id }] },
  });
  expect(
    await api.run("countCampaignAudienceRecipients", {
      filter: audience.filter,
    })
  ).toMatchObject({
    success: { _tag: "Failure", error: { _tag: "OperationUnavailable" } },
  });
  expect(
    await api.run("previewCampaignRecipients", { campaignId: campaign.id })
  ).toMatchObject({
    success: { _tag: "Failure", error: { _tag: "OperationUnavailable" } },
  });
  expect(
    await api.call((client) => client["AdminCampaigns.listDiscountGroups"]())
  ).toMatchObject({ failure: { _tag: "AdminCampaignsUnavailable" } });
  expect(requests.mock.calls).toEqual([]);
});

test("an ordinary host still reads customers through its configured Dotypos", async () => {
  const api = await campaignApi({
    layer: Layer.empty,
    settings: ordinaryProviderSettings,
  });

  expect(
    await api.run("previewCampaignRecipients", { campaignId: campaign.id })
  ).toMatchObject({
    success: { _tag: "Failure", error: { _tag: "OperationUnavailable" } },
  });
  expect(requests.mock.calls.length).toBeGreaterThan(0);
  for (const [target] of requests.mock.calls)
    expect(
      new URL(target instanceof Request ? target.url : String(target)).origin
    ).toBe("https://ordinary-dotypos.invalid");
});

test("an ordinary host still runs its own campaign sending", async () => {
  const api = await campaignApi({
    layer: Layer.empty,
    settings: { ...ordinaryProviderSettings, ...sendingSettings },
  });
  await api.run("retryCampaign", {
    campaignId: campaign.id,
    includeUnconfirmed: false,
  });

  expect(
    api.database.statements.some(({ sql }) => sql.includes("email_campaign"))
  ).toBe(true);
  expect(requests.mock.calls).toEqual([]);
});
