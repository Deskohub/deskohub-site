import { DotyposDiscountGroupSchema } from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { adminCampaignsRpcHandlersOver } from "@deskohub/workspace-backend/features/email-campaigns/admin-campaigns-rpc-handlers";
import { PublishedCampaignEmails } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-composer-options";
import { OperationRequestLedger } from "@deskohub/workspace-backend/features/email-campaigns/backend/operation-request-ledger.service";
import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  AutomationFlow,
  OperationNotFound,
  OperationUnauthorized,
  OperationUnavailable,
} from "@deskohub/workspace-admin-api";
import { withAmbientEnv } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { recordAdministratorAccess } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import { Effect, Layer, Result, Schema } from "effect";
import { administrationHref } from "@/features/administration/administration-href";
import { administrationHeaders } from "@/features/administration/installed-administration.test-utils";
import { monitorWebsiteProviders } from "@/features/administration/website-providers.test-utils";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { pageOutcome } from "@/shared/testing/page-outcome.test-utils";
import { triggerPreviewKey } from "./automation/builder/automation-flow-editing";
import { parseAutomationRunFilters } from "./automation/run-log/automation-run-filters";
import {
  breakPreviewAnswers,
  installedCampaignPreviews,
  makeCampaignTenantFixtures,
  previewTransportFailures,
  recordingCampaignPort,
  syntheticAdminUser,
  syntheticIds,
} from "./installed-campaigns.test-utils";

const access = mockAdministratorAccess("installed-automation");
const requestHeaders = administrationHeaders("/en-US/admin/email-campaigns");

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

const { loadAutomatedCampaign } = await import(
  "./automation/automated-campaign.server"
);
const { loadAutomationFlowBuilderData } = await import(
  "./automation/builder/automation-flow-page-data.server"
);
const { loadAutomationDryRun } = await import(
  "./automation/activation/automation-dry-run.server"
);
const { loadAutomationRun, loadAutomationRunLog } = await import(
  "./automation/run-log/automation-run-log.server"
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

const enUs = { path: "/en-US/admin/email-campaigns" } as const;

describe("installed automation reads and draft authoring", () => {
  test("reads automation detail, flow builder, dry run, run log and run detail from the paired preview", async () => {
    const ownPreview = await previews.open(own, { tenantTag: "Own" });
    const siblingPreview = await previews.open(sibling, {
      tenantTag: "Sibling",
    });

    const ownResult = await previews.run(
      ownPreview,
      async () => {
        const automated = await loadAutomatedCampaign(syntheticIds.automated);
        const builder = await loadAutomationFlowBuilderData(
          automated.automation.flow,
          "en-US"
        );
        const dryRun = await loadAutomationDryRun(automated.automation, {});
        const runLog = await loadAutomationRunLog(
          automated,
          parseAutomationRunFilters({})
        );
        const run = await loadAutomationRun(
          syntheticIds.automated,
          "run-installed-1"
        );
        return { automated, builder, dryRun, runLog, run };
      },
      enUs
    );

    const siblingAutomated = await previews.run(
      siblingPreview,
      () => loadAutomatedCampaign(syntheticIds.automated),
      enUs
    );

    expect(ownResult.automated.campaign.title).toBe("Own Welcome automation");
    expect(siblingAutomated.campaign.title).toBe("Sibling Welcome automation");
    expect(ownResult.builder.savedAudiences.map(({ name }) => name)).toEqual([
      "Own Czech regulars",
      "Own Retired audience",
    ]);
    expect(ownResult.builder.calendarPreviews[triggerPreviewKey]).toMatchObject(
      {
        _tag: "Ready",
        description: "Own every day at 09:00",
      }
    );
    expect(ownResult.dryRun).toEqual(ownPreview.api.fixtures.dryRun);
    expect(Result.isSuccess(ownResult.runLog.summary)).toBe(true);
    expect(Result.isSuccess(ownResult.runLog.runs)).toBe(true);
    expect(Result.isSuccess(ownResult.runLog.health)).toBe(true);
    expect<string>(ownResult.run.run.runId).toBe("run-installed-1");
    expect(
      ownResult.run.conditionWording.audiences.get(syntheticIds.audienceActive)
    ).toBe("Own Czech regulars");
    expectNoLocalExecution();
  });

  test("keeps auth, role revocation, stale and malformed failures separate from optional degradation in flow builder and run log", async () => {
    const domainDegraded = await previews.open(own, {
      operations: {
        previewCalendarExpression: () =>
          Effect.fail(
            new OperationUnavailable({
              code: "phrasing-unavailable",
              message: "Calendar phrasing down",
            })
          ),
        getAutomationRunStats: () =>
          Effect.fail(
            new OperationUnavailable({
              code: "stats-unavailable",
              message: "Stats down",
            })
          ),
        listAutomationRuns: () =>
          Effect.fail(
            new OperationUnavailable({
              code: "runs-unavailable",
              message: "Runs down",
            })
          ),
        getAutomationEngineHealth: () =>
          Effect.fail(
            new OperationUnavailable({
              code: "health-unavailable",
              message: "Health down",
            })
          ),
        getAutomationVersion: () =>
          Effect.fail(
            new OperationNotFound({
              code: "version-not-found",
              message: "Gone",
            })
          ),
        listCampaignAudiences: () =>
          Effect.fail(
            new OperationUnavailable({
              code: "audiences-unavailable",
              message: "Audiences down",
            })
          ),
      },
    });
    const automated = {
      campaign: domainDegraded.api.fixtures.automatedDetail,
      automation: domainDegraded.api.fixtures.automation,
    };

    const degradedLog = await previews.run(
      domainDegraded,
      () => loadAutomationRunLog(automated, parseAutomationRunFilters({})),
      enUs
    );
    expect(Result.isFailure(degradedLog.summary)).toBe(true);
    expect(Result.isFailure(degradedLog.runs)).toBe(true);
    expect(Result.isFailure(degradedLog.health)).toBe(true);
    expect(degradedLog.flows.size).toBe(0);

    const degradedRun = await previews.run(
      domainDegraded,
      () => loadAutomationRun(syntheticIds.automated, "run-installed-1"),
      enUs
    );
    expect(degradedRun.flow).toBeNull();
    expect(degradedRun.conditionWording.audiences.size).toBe(0);

    const signedOut = await previews.open(own, {
      getSession: async () => null,
    });
    expect(
      await previews.run(
        signedOut,
        () =>
          pageOutcome(() =>
            loadAutomationRunLog(automated, parseAutomationRunFilters({}))
          ),
        enUs
      )
    ).toEqual({
      kind: "redirect",
      location:
        "/en-US/auth/sign-in?returnTo=%2Fen-US%2Fadmin%2Femail-campaigns",
    });

    const portRevoked = await previews.open(own, {
      operations: {
        previewCalendarExpression: () =>
          Effect.fail(
            new OperationUnauthorized({
              code: "administrator-required",
              message: "Revoked",
            })
          ),
        getAutomationRunStats: () =>
          Effect.fail(
            new OperationUnauthorized({
              code: "administrator-required",
              message: "Revoked",
            })
          ),
        listCampaignAudiences: () =>
          Effect.fail(
            new OperationUnauthorized({
              code: "administrator-required",
              message: "Revoked",
            })
          ),
      },
    });
    expect(
      await previews.run(
        portRevoked,
        () =>
          pageOutcome(() =>
            loadAutomationFlowBuilderData(automated.automation.flow, "en-US")
          ),
        enUs
      )
    ).toEqual({ kind: "not-found" });
    expect(
      await previews.run(
        portRevoked,
        () =>
          pageOutcome(() =>
            loadAutomationRunLog(automated, parseAutomationRunFilters({}))
          ),
        enUs
      )
    ).toEqual({ kind: "not-found" });
    expect(
      await previews.run(
        portRevoked,
        () =>
          pageOutcome(() =>
            loadAutomationRun(syntheticIds.automated, "run-installed-1")
          ),
        enUs
      )
    ).toEqual({ kind: "not-found" });

    for (const [, transform] of previewTransportFailures) {
      const broken = await previews.open(own);
      breakPreviewAnswers(broken, transform);
      await expect(
        previews.run(
          broken,
          () =>
            loadAutomationFlowBuilderData(automated.automation.flow, "en-US"),
          enUs
        )
      ).rejects.toThrow();
      await expect(
        previews.run(
          broken,
          () => loadAutomationRunLog(automated, parseAutomationRunFilters({})),
          enUs
        )
      ).rejects.toThrow();
      await expect(
        previews.run(
          broken,
          () => loadAutomationDryRun(automated.automation, {}),
          enUs
        )
      ).rejects.toThrow();
    }
    expectNoLocalExecution();
  });

  test("validates explicit locale in flow builder before dispatching", async () => {
    const preview = await previews.open(own);
    const callWithInvalidLocale = (): Promise<unknown> =>
      Reflect.apply(loadAutomationFlowBuilderData, undefined, [
        preview.api.fixtures.flow,
        "xx-XX",
      ]);
    expect(
      await previews.run(
        preview,
        () => pageOutcome(callWithInvalidLocale),
        enUs
      )
    ).toEqual({ kind: "not-found" });
    expect(preview.api.posts).toEqual([]);
    expectNoLocalExecution();
  });

  test("allows updateAutomationFlow draft save and refuses execution lifecycle operations before dispatch", async () => {
    const preview = await previews.open(own, { tenantTag: "Own" });
    const encodedFlow = Schema.encodeSync(AutomationFlow)(
      preview.api.fixtures.flow
    );

    const saved = await previews.run(
      preview,
      () =>
        runCampaignOperation({
          operation: "updateAutomationFlow",
          input: {
            campaignId: syntheticIds.automated,
            flow: encodedFlow,
          },
        }),
      enUs
    );

    expect(saved?.data?._tag).toBe("Success");
    expect(preview.api.calls).toHaveLength(1);
    expect(preview.api.calls[0]).toMatchObject({
      operation: "updateAutomationFlow",
      actor: syntheticAdminUser.id,
    });
    expect(revalidatedPaths).toContain(
      administrationHref("/[locale]/admin/email-campaigns/[campaignId]", {
        campaignId: syntheticIds.automated,
      })
    );
    expectNoLocalExecution();
  });

  test("preserves local automation reads outside an installed preview", async () => {
    await withAmbientEnv({ WORKSPACE_ADMIN_TRANSPORT: "local" }, async () => {
      const automated = await loadAutomatedCampaign(syntheticIds.automated);
      expect(automated.campaign.title).toBe("Local Welcome automation");
    });
    expect(access.reads()).toBe(1);
    expect(localPort.calls.map(({ operation }) => operation)).toEqual([
      "getCampaign",
      "getAutomation",
    ]);
  });
});
