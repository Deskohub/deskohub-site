import { DotyposDiscountGroupSchema } from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { adminCampaignsRpcHandlersOver } from "@deskohub/workspace-backend/features/email-campaigns/admin-campaigns-rpc-handlers";
import { PublishedCampaignEmails } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-composer-options";
import { OperationRequestLedger } from "@deskohub/workspace-backend/features/email-campaigns/backend/operation-request-ledger.service";
import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { DotyposRejected } from "@deskohub/dotypos";
import { OperationNotFound } from "@deskohub/workspace-admin-api";
import { withAmbientEnv } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { recordAdministratorAccess } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import { Effect, Layer } from "effect";
import { administrationHref } from "@/features/administration/administration-href";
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
  syntheticAdminUser,
  syntheticIds,
} from "./installed-campaigns.test-utils";

const access = mockAdministratorAccess("installed-audiences");
const requestHeaders = administrationHeaders("/en-US/admin/email-audiences");

let routeLocale: string = "en-US";
const revalidatedPaths: string[] = [];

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
const localPort = recordingCampaignPort(CampaignOperations, localFixtures);
const originalOperationsLive = CampaignOperations.Live;
const originalGrantsLive = AccountRoleGrants.Live;
CampaignOperations.Live = localPort.layer;
AccountRoleGrants.Live = Layer.mock(AccountRoleGrants, {
  has: () => Effect.succeed(true),
});

const { loadAudienceEditor, loadAudienceList, loadAudienceOptions } =
  await import("./audiences/audience-page-data.server");
const { loadAudienceValueLookups } = await import(
  "./audiences/audience-value-lookups.server"
);
const { loadDiscountGroupOptions } = await import(
  "./audiences/discount-group-options.server"
);
const { loadAudienceBreadcrumbLabel } = await import(
  "./campaign-page-data.server"
);
const { runCampaignOperation } = await import("./campaign-operations.actions");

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
});

beforeEach(() => {
  access.reset();
  routeLocale = "en-US";
  localPort.calls.length = 0;
  revalidatedPaths.length = 0;
});

const expectNoLocalExecution = () => {
  expect(access.reads()).toBe(0);
  expect(localPort.calls).toEqual([]);
  expectNoWebsiteProviders();
};

const enUs = { path: "/en-US/admin/email-audiences" } as const;

describe("installed audience reads and management", () => {
  test("reads saved audiences, options, editor, breadcrumbs, value lookups and discount groups from the paired preview", async () => {
    const ownPreview = await previews.open(own, { tenantTag: "Own" });
    const siblingPreview = await previews.open(sibling, {
      tenantTag: "Sibling",
    });

    const ownResult = await previews.run(
      ownPreview,
      async () => ({
        list: await loadAudienceList(),
        options: await loadAudienceOptions(),
        editor: await loadAudienceEditor(syntheticIds.audienceActive),
        crumb: await loadAudienceBreadcrumbLabel(syntheticIds.audienceActive),
        lookups: await loadAudienceValueLookups(),
        groups: await loadDiscountGroupOptions(),
      }),
      enUs
    );

    const siblingGroups = await previews.run(
      siblingPreview,
      () => loadDiscountGroupOptions(),
      enUs
    );

    expect(
      ownResult.list.map(({ title, archived }) => [title, archived])
    ).toEqual([
      ["Own Czech regulars", false],
      ["Own Retired audience", true],
    ]);
    expect(ownResult.options.map(({ title }) => title)).toEqual([
      "Own Czech regulars",
    ]);
    expect(ownResult.editor).toMatchObject({
      id: syntheticIds.audienceActive,
      title: "Own Czech regulars",
      archived: false,
    });
    expect(ownResult.crumb).toBe("Own Czech regulars");
    expect(ownResult.groups).toEqual([
      { id: "10", name: "Group 10" },
      { id: "20", name: "Own VIP" },
    ]);
    expect(siblingGroups).toEqual([
      { id: "10", name: "Group 10" },
      { id: "20", name: "Sibling VIP" },
    ]);
    expect(ownResult.lookups.discountGroups).toEqual(ownResult.groups);
    expect(ownResult.lookups.campaigns?.map(({ name }) => name)).toEqual([
      "Own Autumn draft",
      "Own Sent newsletter",
      "Own Welcome automation",
    ]);
    expectNoLocalExecution();
  });

  test("degrades discount groups to undefined only when paired Dotypos fails, never on auth, stale, or malformed failures", async () => {
    const dotyposDown = await previews.open(own, {
      discountGroups: Effect.fail(
        new DotyposRejected({
          operation: "getDiscountGroups",
          reason: "invalid-response",
          message: "Synthetic Dotypos outage",
        })
      ),
    });
    expect(
      await previews.run(dotyposDown, () => loadDiscountGroupOptions(), enUs)
    ).toBeUndefined();

    const signedOut = await previews.open(own, {
      getSession: async () => null,
    });
    expect(
      await previews.run(
        signedOut,
        () => pageOutcome(() => loadDiscountGroupOptions()),
        enUs
      )
    ).toEqual({
      kind: "redirect",
      location:
        "/en-US/auth/sign-in?returnTo=%2Fen-US%2Fadmin%2Femail-audiences",
    });

    const forbidden = await previews.open(own, {
      hasGrant: () => Effect.succeed(false),
    });
    expect(
      await previews.run(
        forbidden,
        () => pageOutcome(() => loadDiscountGroupOptions()),
        enUs
      )
    ).toEqual({ kind: "not-found" });

    for (const [, transform] of previewTransportFailures) {
      const broken = await previews.open(own);
      breakPreviewAnswers(broken, transform);
      await expect(
        previews.run(broken, () => loadDiscountGroupOptions(), enUs)
      ).rejects.toThrow();
    }

    const closed = await previews.open(own);
    await expect(
      previews.run(
        closed,
        async () => {
          await closed.close();
          return loadDiscountGroupOptions();
        },
        enUs
      )
    ).rejects.toThrow();
    expectNoLocalExecution();
  });

  test("returns 404 for a missing audience editor record and undefined for a missing breadcrumb", async () => {
    const preview = await previews.open(own, {
      operations: {
        getCampaignAudience: () =>
          Effect.fail(
            new OperationNotFound({
              code: "audience-not-found",
              message: "Missing",
            })
          ),
      },
    });

    expect(
      await previews.run(
        preview,
        () =>
          pageOutcome(() => loadAudienceEditor(syntheticIds.audienceActive)),
        enUs
      )
    ).toEqual({ kind: "not-found" });
    expect(
      await previews.run(
        preview,
        () => loadAudienceBreadcrumbLabel(syntheticIds.audienceActive),
        enUs
      )
    ).toBeUndefined();
    expectNoLocalExecution();
  });

  test("runs safe audience authoring actions and revalidates audience pages", async () => {
    const preview = await previews.open(own, { tenantTag: "Own" });
    const filter = preview.api.fixtures.audienceActive.filter;

    const created = await previews.run(
      preview,
      () =>
        runCampaignOperation({
          operation: "createCampaignAudience",
          input: {
            requestId: syntheticIds.requestId,
            audience: { title: "New audience", filter },
          },
        }),
      enUs
    );
    const updated = await previews.run(
      preview,
      () =>
        runCampaignOperation({
          operation: "updateCampaignAudience",
          input: { audienceId: syntheticIds.audienceActive, title: "Renamed" },
        }),
      enUs
    );
    const archived = await previews.run(
      preview,
      () =>
        runCampaignOperation({
          operation: "archiveCampaignAudience",
          input: { audienceId: syntheticIds.audienceActive },
        }),
      enUs
    );
    const unarchived = await previews.run(
      preview,
      () =>
        runCampaignOperation({
          operation: "unarchiveCampaignAudience",
          input: { audienceId: syntheticIds.audienceActive },
        }),
      enUs
    );
    const deleted = await previews.run(
      preview,
      () =>
        runCampaignOperation({
          operation: "deleteCampaignAudience",
          input: { audienceId: syntheticIds.audienceActive },
        }),
      enUs
    );

    for (const res of [created, updated, archived, unarchived, deleted]) {
      expect(res?.data?._tag).toBe("Success");
    }
    expect(preview.api.calls[0]).toMatchObject({
      operation: "createCampaignAudience",
      actor: syntheticAdminUser.id,
      input: { requestId: syntheticIds.requestId },
    });
    expect(revalidatedPaths).toContain(
      administrationHref("/[locale]/admin/email-audiences/[audienceId]", {
        audienceId: syntheticIds.audienceActive,
      })
    );
    expectNoLocalExecution();
  });

  test("preserves local audience reads outside an installed preview", async () => {
    await withAmbientEnv({ WORKSPACE_ADMIN_TRANSPORT: "local" }, async () => {
      const editor = await loadAudienceEditor(syntheticIds.audienceActive);
      expect(editor.title).toBe("Local Czech regulars");
    });
    expect(access.reads()).toBe(1);
    expect(localPort.calls.map(({ operation }) => operation)).toEqual([
      "getCampaignAudience",
    ]);
  });
});
