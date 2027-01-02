import { DotyposDiscountGroupSchema } from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { adminCampaignsRpcHandlersOver } from "@deskohub/workspace-backend/features/email-campaigns/admin-campaigns-rpc-handlers";
import { OperationRequestLedger } from "@deskohub/workspace-backend/features/email-campaigns/backend/operation-request-ledger.service";
import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  OperationConflict,
  OperationInputInvalid,
  OperationNotFound,
  OperationUnauthorized,
  OperationUnavailable,
} from "@deskohub/workspace-admin-api";
import { PublishedCampaignEmails } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-composer-options";
import { withAmbientEnv } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { recordAdministratorAccess } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import { Effect, Layer } from "effect";
import { administrationHref } from "@/features/administration/administration-href";
import { m } from "@/features/administration/i18n";
import { administrationHeaders } from "@/features/administration/installed-administration.test-utils";
import { monitorWebsiteProviders } from "@/features/administration/website-providers.test-utils";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { pageOutcome } from "@/shared/testing/page-outcome.test-utils";
import {
  breakPreviewAnswers,
  installedCampaignPreviews,
  makeCampaignTenantFixtures,
  previewTransportFailures,
  recordingCampaignPort,
  sampleBodyDocument,
  syntheticAdminUser,
  syntheticIds,
} from "./installed-campaigns.test-utils";

const access = mockAdministratorAccess("installed-campaigns");
const requestHeaders = administrationHeaders("/cs-CZ/admin/email-campaigns");

let routeLocale: string = "cs-CZ";
const revalidatedPaths: string[] = [];
let localRenderCalls = 0;
let localPublishedEmailsCalls = 0;

mock.module("server-only", () => ({}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: () => undefined,
  connection: async () => undefined,
}));
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
  headers: requestHeaders.read,
}));
mock.module("next/root-params", () => ({
  locale: () => Promise.resolve(routeLocale),
}));
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  revalidatePath: () => undefined,
  revalidateTag: () => undefined,
}));
mock.module("@/features/i18n/server/revalidate-localized-path", () => ({
  revalidateLocalizedPath: (path: string) => {
    revalidatedPaths.push(path);
  },
}));

const campaignEmailModule = await import("../campaign-email");
mock.module("../campaign-email", () => ({
  ...campaignEmailModule,
  renderCampaignEmailPreview: (
    input: Parameters<typeof campaignEmailModule.renderCampaignEmailPreview>[0]
  ) => {
    localRenderCalls += 1;
    return Effect.succeed({
      subject: input.content.subject,
      html: `<p data-local-render="true">${input.templateKey}</p>`,
      text: input.content.subject,
    });
  },
}));

const expectNoWebsiteProviders = await monitorWebsiteProviders();

const { CampaignOperations } = await import(
  "../backend/campaign-operations.service"
);
const { AccountRoleGrants } = await import(
  "@/features/administrators/backend/account-role-grants.service"
);

const localFixtures = makeCampaignTenantFixtures(
  "Local",
  DotyposDiscountGroupSchema
);
const localPort = recordingCampaignPort(CampaignOperations, localFixtures, {
  sendCampaign: () =>
    Effect.succeed({
      sendId: syntheticIds.sendId,
      recipientCount: 1,
      status: "sending",
    }),
  testSendCampaign: () =>
    Effect.succeed({
      locales: ["cs-CZ"],
      recipients: [localFixtures.testSendInbox],
      codeExpiresAt: "2026-10-06T08:00:00Z",
    }),
});
const originalOperationsLive = CampaignOperations.Live;
const originalGrantsLive = AccountRoleGrants.Live;
const originalPublishedDefault = PublishedCampaignEmails.Default;
CampaignOperations.Live = localPort.layer;
AccountRoleGrants.Live = Layer.mock(AccountRoleGrants, {
  has: () => Effect.succeed(true),
});
PublishedCampaignEmails.Default = Layer.succeed(PublishedCampaignEmails, {
  list: Effect.sync(() => {
    localPublishedEmailsCalls += 1;
    return localFixtures.publishedEmails;
  }),
});

const { loadCampaignList } = await import(
  "./campaign-list/campaign-list-page-data.server"
);
const {
  loadAdminCampaign,
  loadCampaignBreadcrumbLabel,
  loadCampaignDelivery,
  loadCampaignEditorContent,
} = await import("./campaign-page-data.server");
const { loadCampaignComposerOptions } = await import(
  "./composer/campaign-composer-data.server"
);
const { loadRecipientPreview } = await import(
  "./sending/recipient-preview.server"
);
const { loadSentCampaign } = await import("./sending/sent-campaign.server");
const { loadSentCampaignEmails } = await import(
  "./sending/sent-campaign-email.server"
);
const { runCampaignOperation } = await import("./campaign-operations.actions");
const { campaignOperationAction } = await import(
  "./campaign-operation-action.server"
);

const previews = installedCampaignPreviews(requestHeaders, {
  recordAdministratorAccess,
  adminCampaignsRpcHandlersOver,
  CampaignOperations,
  PublishedCampaignEmails,
  OperationRequestLedger,
  DotyposServiceMock,
  DotyposDiscountGroupSchema,
});

afterAll(() => {
  CampaignOperations.Live = originalOperationsLive;
  AccountRoleGrants.Live = originalGrantsLive;
  PublishedCampaignEmails.Default = originalPublishedDefault;
});

beforeEach(() => {
  access.reset();
  routeLocale = "cs-CZ";
  localPort.calls.length = 0;
  revalidatedPaths.length = 0;
  localRenderCalls = 0;
  localPublishedEmailsCalls = 0;
});

const expectNoLocalExecution = () => {
  expect(access.reads()).toBe(0);
  expect(localPort.calls).toEqual([]);
  expect(localRenderCalls).toBe(0);
  expect(localPublishedEmailsCalls).toBe(0);
  expectNoWebsiteProviders();
};

const enUs = { path: "/en-US/admin/email-campaigns" } as const;

describe("installed campaign page reads", () => {
  test("reads list, editor, published email picker, template preview, recipient preview, sent status and breadcrumbs from the paired preview", async () => {
    const ownPreview = await previews.open(own, { tenantTag: "Own" });
    const siblingPreview = await previews.open(sibling, {
      tenantTag: "Sibling",
    });

    const ownResult = await previews.run(ownPreview, async () => ({
      list: await loadCampaignList(Promise.resolve(undefined)),
      delivery: await loadCampaignDelivery(syntheticIds.onceDraft),
      detail: await loadAdminCampaign(syntheticIds.onceDraft),
      editor: await loadCampaignEditorContent(syntheticIds.onceDraft, "once"),
      crumb: await loadCampaignBreadcrumbLabel(syntheticIds.onceDraft),
      composer: await loadCampaignComposerOptions(),
      recipients: await loadRecipientPreview(syntheticIds.onceDraft),
      sent: await loadSentCampaign(syntheticIds.onceSent),
      sentEmails: await loadSentCampaignEmails(
        ownPreview.api.fixtures.onceSent
      ),
    }));

    const siblingList = await previews.run(siblingPreview, () =>
      loadCampaignList(Promise.resolve("once"))
    );

    expect(ownResult.list.map(({ title }) => title)).toEqual([
      "Own Autumn draft",
      "Own Sent newsletter",
      "Own Welcome automation",
    ]);
    expect(siblingList.map(({ title }) => title)).toEqual([
      "Sibling Autumn draft",
      "Sibling Sent newsletter",
    ]);
    expect(ownResult.delivery).toBe("once");
    expect(ownResult.detail.title).toBe("Own Autumn draft");
    expect(ownResult.editor.title).toBe("Own Autumn draft");
    expect(ownResult.crumb).toBe("Own Autumn draft");
    expect(ownResult.composer.publishedEmails).toEqual(
      ownPreview.api.fixtures.publishedEmails
    );
    expect(ownResult.composer.adminInbox).toBe(
      ownPreview.api.fixtures.testSendInbox
    );
    expect(ownResult.composer.templates).toEqual([
      expect.objectContaining({
        key: "workspace",
        name: "Own Workspace",
        previewHtml: '<p data-tenant="Own">Content:en-US</p>',
      }),
    ]);
    expect(ownResult.recipients).toMatchObject({
      kind: "resolved",
      audienceTitle: "Own Czech regulars",
      resolution: {
        campaignTitle: "Own Autumn draft",
        campaignPurpose: "marketing",
        audienceTitle: "Own Czech regulars",
        totalRecipients: 1,
        locales: ["cs-CZ"],
      },
    });
    expect(ownResult.sent).toEqual({
      send: ownPreview.api.fixtures.send,
      audienceTitle: "Own Czech regulars",
    });
    expect(ownResult.sentEmails).toEqual([
      expect.objectContaining({
        locale: "cs-CZ",
        html: '<p data-tenant="Own">Campaign:cs-CZ</p>',
      }),
      expect.objectContaining({
        locale: "en-US",
        html: '<p data-tenant="Own">Campaign:en-US</p>',
      }),
    ]);
    expect(
      ownPreview.api.calls.some(
        ({ operation }) => operation === "previewCampaignTemplate"
      )
    ).toBe(true);
    expect(
      ownPreview.api.calls.every(({ actor }) => actor === syntheticAdminUser.id)
    ).toBe(true);
    expectNoLocalExecution();
  });

  test("redirects signed-out visitors to sign-in and 404s unauthorized, review, or revoked callers per invocation", async () => {
    const signedOut = await previews.open(own, {
      getSession: async () => null,
    });
    const forbidden = await previews.open(own, {
      hasGrant: () => Effect.succeed(false),
    });
    const review = await previews.open(own, { review: true });

    let granted = true;
    const revoked = await previews.open(own, {
      hasGrant: () => Effect.succeed(granted),
    });

    expect(
      await previews.run(signedOut, () =>
        pageOutcome(() => loadCampaignList(Promise.resolve(undefined)))
      )
    ).toEqual({
      kind: "redirect",
      location:
        "/cs-CZ/auth/sign-in?returnTo=%2Fcs-CZ%2Fadmin%2Femail-campaigns",
    });

    for (const denied of [forbidden, review]) {
      expect(
        await previews.run(denied, () =>
          pageOutcome(() => loadCampaignComposerOptions())
        )
      ).toEqual({ kind: "not-found" });
      expect(
        await previews.run(denied, () =>
          pageOutcome(() =>
            loadSentCampaignEmails(denied.api.fixtures.onceSent)
          )
        )
      ).toEqual({ kind: "not-found" });
    }

    expect(
      await previews.run(revoked, () =>
        loadCampaignList(Promise.resolve(undefined))
      )
    ).toHaveLength(3);
    granted = false;
    expect(
      await previews.run(revoked, () =>
        pageOutcome(() => loadCampaignList(Promise.resolve(undefined)))
      )
    ).toEqual({ kind: "not-found" });
    expectNoLocalExecution();
  });

  test("never degrades auth, stale, or malformed failures into empty data on sent emails or recipient preview", async () => {
    const portAuthRevoked = await previews.open(own, {
      operations: {
        previewCampaignTemplate: () =>
          Effect.fail(
            new OperationUnauthorized({
              code: "administrator-required",
              message: "Revoked",
            })
          ),
      },
    });
    expect(
      await previews.run(portAuthRevoked, () =>
        pageOutcome(() =>
          loadSentCampaignEmails(portAuthRevoked.api.fixtures.onceSent)
        )
      )
    ).toEqual({ kind: "not-found" });

    const domainRenderFailed = await previews.open(own, {
      operations: {
        previewCampaignTemplate: () =>
          Effect.fail(
            new OperationInputInvalid({
              code: "published-email-invalid",
              message: "Broken template",
            })
          ),
        previewCampaignRecipients: () =>
          Effect.fail(
            new OperationUnavailable({
              code: "recipient-resolution-unavailable",
              message: "Dotypos timeout",
            })
          ),
      },
    });
    const degradedEmails = await previews.run(domainRenderFailed, () =>
      loadSentCampaignEmails(domainRenderFailed.api.fixtures.onceSent)
    );
    expect(degradedEmails.map(({ html }) => html)).toEqual([
      undefined,
      undefined,
    ]);
    const degradedRecipients = await previews.run(domainRenderFailed, () =>
      loadRecipientPreview(syntheticIds.onceDraft)
    );
    expect(degradedRecipients.kind).toBe("unavailable");

    const malformedEmails = await previews.open(own, {
      rawPublishedEmails: [
        {
          emailId: syntheticIds.emailId,
          title: "Bad locale",
          purpose: "marketing",
          locales: ["xx-XX"],
          compatibleWithOnce: true,
          compatibleWithAutomated: false,
          requiredTriggers: [],
        },
      ],
    });
    await expect(
      previews.run(malformedEmails, () => loadCampaignComposerOptions())
    ).rejects.toThrow();

    const malformedOpOutput = await previews.open(own, {
      rawOperationAnswer: {
        _tag: "Success",
        output: { unexpected: "shape" },
      },
    });
    await expect(
      previews.run(malformedOpOutput, () =>
        loadSentCampaignEmails(malformedOpOutput.api.fixtures.onceSent)
      )
    ).rejects.toThrow();

    const malformedOpError = await previews.open(own, {
      rawOperationAnswer: {
        _tag: "Failure",
        error: { _tag: "UnknownErrorTag" },
      },
    });
    await expect(
      previews.run(malformedOpError, () =>
        loadSentCampaignEmails(malformedOpError.api.fixtures.onceSent)
      )
    ).rejects.toThrow();
    expect(
      await previews.run(
        malformedOpOutput,
        () =>
          runCampaignOperation({
            operation: "deleteCampaign",
            input: { campaignId: syntheticIds.onceDraft },
          }),
        enUs
      )
    ).toEqual({
      serverError: m.emailCampaignsActionFailedUnexpectedly(
        {},
        { locale: "en-US" }
      ),
    });

    for (const [, transform] of previewTransportFailures) {
      const broken = await previews.open(own);
      breakPreviewAnswers(broken, transform);
      await expect(
        previews.run(broken, () =>
          loadSentCampaignEmails(broken.api.fixtures.onceSent)
        )
      ).rejects.toThrow();
      await expect(
        previews.run(broken, () => loadRecipientPreview(syntheticIds.onceDraft))
      ).rejects.toThrow();
    }
    expectNoLocalExecution();
  });

  test("validates route locale before dispatching to the paired API", async () => {
    routeLocale = "xx-XX";
    const preview = await previews.open(own);

    expect(
      await previews.run(preview, () =>
        pageOutcome(() => loadCampaignList(Promise.resolve(undefined)))
      )
    ).toEqual({ kind: "not-found" });
    expect(preview.api.posts).toEqual([]);
    expectNoLocalExecution();
  });

  test("rejects reads once the preview session or request scope closes", async () => {
    const preview = await previews.open(own);
    const gate = Promise.withResolvers<void>();
    let late: ReturnType<typeof loadCampaignList> | undefined;
    await previews.run(preview, async () => {
      late = gate.promise.then(() =>
        loadCampaignList(Promise.resolve(undefined))
      );
    });
    gate.resolve();
    await expect(late).rejects.toThrow();

    await expect(
      previews.run(preview, async () => {
        await preview.close();
        return loadCampaignList(Promise.resolve(undefined));
      })
    ).rejects.toThrow();
    expect(preview.api.posts).toEqual([]);
    expectNoLocalExecution();
  });
});

describe("installed campaign authoring actions", () => {
  test("runs safe draft authoring actions through the paired API, preserves requestId ledger input, and revalidates pages", async () => {
    const preview = await previews.open(own, { tenantTag: "Own" });

    const created = await previews.run(
      preview,
      () =>
        runCampaignOperation({
          operation: "createCampaign",
          input: {
            requestId: syntheticIds.requestId,
            campaign: {
              title: "Draft title",
              purpose: "marketing",
              templateKey: "workspace",
              audienceId: syntheticIds.audienceActive,
              content: {
                "cs-CZ": {
                  subject: "Subject",
                  preheader: "Preheader",
                  bodyDocument: sampleBodyDocument,
                },
              },
            },
          },
        }),
      enUs
    );

    const updated = await previews.run(
      preview,
      () =>
        runCampaignOperation({
          operation: "updateCampaign",
          input: {
            campaignId: syntheticIds.onceDraft,
            templateKey: "workspace",
            emailId: syntheticIds.emailId,
          },
        }),
      enUs
    );

    const duplicated = await previews.run(
      preview,
      () =>
        runCampaignOperation({
          operation: "duplicateCampaign",
          input: {
            campaignId: syntheticIds.onceDraft,
            requestId: syntheticIds.requestId,
          },
        }),
      enUs
    );

    const deleted = await previews.run(
      preview,
      () =>
        runCampaignOperation({
          operation: "deleteCampaign",
          input: { campaignId: syntheticIds.onceDraft },
        }),
      enUs
    );

    const previewed = await previews.run(
      preview,
      () =>
        runCampaignOperation({
          operation: "previewCampaignTemplate",
          input: {
            templateKey: "workspace",
            preview: {
              _tag: "PublishedEmail",
              emailId: syntheticIds.emailId,
              locale: "cs-CZ",
            },
          },
        }),
      enUs
    );

    expect(created?.data?._tag).toBe("Success");
    expect(updated?.data?._tag).toBe("Success");
    expect(duplicated?.data?._tag).toBe("Success");
    expect(deleted?.data?._tag).toBe("Success");
    expect(previewed?.data).toMatchObject({
      _tag: "Success",
      output: { html: '<p data-tenant="Own">PublishedEmail:cs-CZ</p>' },
    });
    expect(preview.api.calls[0]).toMatchObject({
      operation: "createCampaign",
      actor: syntheticAdminUser.id,
      locale: "en-US",
      input: { requestId: syntheticIds.requestId },
    });
    expect(preview.api.calls[2]).toMatchObject({
      operation: "duplicateCampaign",
      input: { requestId: syntheticIds.requestId },
    });
    expect(revalidatedPaths).toContain(
      administrationHref("/[locale]/admin/email-campaigns")
    );
    expect(revalidatedPaths).toContain(
      administrationHref("/[locale]/admin/email-campaigns/[campaignId]", {
        campaignId: syntheticIds.onceDraft,
      })
    );
    expectNoLocalExecution();
  });

  test.each([
    [
      "testSendCampaign",
      {
        campaignId: syntheticIds.onceDraft,
        recipients: [testEmailAddress("blocked-test")],
      },
    ],
    [
      "sendCampaign",
      { campaignId: syntheticIds.onceDraft, confirmationCode: "SYNTHETIC" },
    ],
    ["retryCampaign", { campaignId: syntheticIds.onceSent }],
    ["dryRunAutomation", { campaignId: syntheticIds.automated }],
    [
      "activateAutomation",
      { campaignId: syntheticIds.automated, previewId: "preview-installed-1" },
    ],
    ["pauseAutomation", { campaignId: syntheticIds.automated }],
    ["resumeAutomation", { campaignId: syntheticIds.automated }],
    ["archiveAutomation", { campaignId: syntheticIds.automated }],
  ] as const)(
    "explicitly refuses unsafe %s before dispatch even with arbitrary input",
    async (operation, input) => {
      const preview = await previews.open(own);

      const validRes = await previews.run(
        preview,
        () => campaignOperationAction({ operation, input }),
        enUs
      );
      const arbitraryRes = await previews.run(
        preview,
        () =>
          campaignOperationAction({
            operation,
            input: { unexpected: "arbitrary-payload" },
          }),
        enUs
      );

      for (const res of [validRes, arbitraryRes]) {
        expect(res?.data).toMatchObject({
          _tag: "Failure",
          category: "OperationUnavailable",
          code: "preview-operation-unavailable",
        });
      }
      expect(preview.api.posts).toEqual([]);
      expect(preview.api.calls).toEqual([]);
      expect(revalidatedPaths).toEqual([]);
      expectNoLocalExecution();
    }
  );

  test("an unavailable campaign action still checks the current administrator before refusing", async () => {
    let granted = false;
    const preview = await previews.open(own, {
      hasGrant: () => Effect.succeed(granted),
    });
    const submit = () =>
      previews.run(
        preview,
        () =>
          campaignOperationAction({
            operation: "dryRunAutomation",
            input: { campaignId: syntheticIds.automated },
          }),
        enUs
      );
    expect((await submit())?.data).toMatchObject({
      _tag: "Failure",
      category: "OperationUnauthorized",
    });
    granted = true;
    expect((await submit())?.data).toMatchObject({
      _tag: "Failure",
      category: "OperationUnavailable",
    });
    granted = false;
    expect((await submit())?.data).toMatchObject({
      _tag: "Failure",
      category: "OperationUnauthorized",
    });
    expect(preview.api.posts).toEqual([]);
    expect(revalidatedPaths).toEqual([]);
    expectNoLocalExecution();
  });

  test("refuses malformed input for allowed operations before dispatch", async () => {
    const preview = await previews.open(own);

    const result = await previews.run(
      preview,
      () =>
        campaignOperationAction({
          operation: "deleteCampaign",
          input: {
            campaignId: syntheticIds.onceDraft,
            extraField: "forbidden",
          },
        }),
      enUs
    );

    expect(result?.data).toMatchObject({
      _tag: "Failure",
      category: "OperationInputInvalid",
      code: "input-invalid",
    });
    expect(preview.api.posts).toEqual([]);
    expectNoLocalExecution();
  });

  test("returns domain refusals as Failure data and surfaces auth/revocation/stale failures without revalidation", async () => {
    let granted = true;
    const preview = await previews.open(own, {
      hasGrant: () => Effect.succeed(granted),
      operations: {
        updateCampaign: () =>
          Effect.fail(
            new OperationConflict({
              code: "campaign-read-only",
              message: "Campaign is sent",
            })
          ),
        deleteCampaign: () =>
          Effect.fail(
            new OperationNotFound({
              code: "campaign-not-found",
              message: "Missing",
            })
          ),
      },
    });

    const conflict = await previews.run(
      preview,
      () =>
        runCampaignOperation({
          operation: "updateCampaign",
          input: { campaignId: syntheticIds.onceDraft, title: "New" },
        }),
      enUs
    );
    expect(conflict?.data).toMatchObject({
      _tag: "Failure",
      category: "OperationConflict",
      code: "campaign-read-only",
    });

    granted = false;
    const revoked = await previews.run(
      preview,
      () =>
        runCampaignOperation({
          operation: "deleteCampaign",
          input: { campaignId: syntheticIds.onceDraft },
        }),
      enUs
    );
    expect(revoked?.data).toMatchObject({
      _tag: "Failure",
      category: "OperationUnauthorized",
      code: "administrator-required",
    });
    expect(revalidatedPaths).toEqual([]);

    const unexpected = {
      serverError: m.emailCampaignsActionFailedUnexpectedly(
        {},
        { locale: "en-US" }
      ),
    };
    for (const [, transform] of previewTransportFailures) {
      const broken = await previews.open(own);
      breakPreviewAnswers(broken, transform);
      expect(
        await previews.run(
          broken,
          () =>
            runCampaignOperation({
              operation: "deleteCampaign",
              input: { campaignId: syntheticIds.onceDraft },
            }),
          enUs
        )
      ).toEqual(unexpected);
    }

    const closedPreview = await previews.open(own);
    expect(
      await previews.run(
        closedPreview,
        async () => {
          await closedPreview.close();
          return runCampaignOperation({
            operation: "deleteCampaign",
            input: { campaignId: syntheticIds.onceDraft },
          });
        },
        enUs
      )
    ).toEqual(unexpected);
    expect(revalidatedPaths).toEqual([]);
    expectNoLocalExecution();
  });
});

describe("campaigns outside an installed preview", () => {
  test("preserves local gate, local reads, local port and sending operations", async () => {
    await withAmbientEnv({ WORKSPACE_ADMIN_TRANSPORT: "local" }, async () => {
      const list = await loadCampaignList(Promise.resolve(undefined));
      const detail = await loadAdminCampaign(syntheticIds.onceDraft);
      const editor = await loadCampaignEditorContent(
        syntheticIds.onceDraft,
        "once"
      );
      const sent = await loadSentCampaign(syntheticIds.onceSent);
      const sentEmails = await loadSentCampaignEmails(localFixtures.onceSent);
      expect(list.map(({ title }) => title)).toContain("Local Autumn draft");
      expect(detail.title).toBe("Local Autumn draft");
      expect(editor.title).toBe("Local Autumn draft");
      expect(sent.audienceTitle).toBe("Local Czech regulars");
      expect(sentEmails).toHaveLength(2);

      const testSent = await requestHeaders.run(
        new Headers({
          referer: "https://deskohub.test/en-US/admin/email-campaigns",
        }),
        () =>
          runCampaignOperation({
            operation: "testSendCampaign",
            input: {
              campaignId: syntheticIds.onceDraft,
              recipients: [localFixtures.testSendInbox],
            },
          })
      );
      expect(testSent?.data?._tag).toBe("Success");
    });

    expect(access.reads()).toBeGreaterThan(0);
    expect(localPort.calls.map(({ operation }) => operation)).toContain(
      "testSendCampaign"
    );
  });
});
