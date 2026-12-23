import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { OperationNotFound } from "@deskohub/workspace-admin-api";
import { CurrentAdministrator } from "@deskohub/workspace-backend/features/administrators/backend/current-administrator";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  CallerForbidden,
  type CampaignOperationAnswer,
} from "@deskohub/workspace-rpc";
import { Effect, Result } from "effect";
import * as nextCache from "next/cache";
import { requestLocaleScope } from "@/features/i18n/server/request-locale-scope";
import { withWorkspaceRequestContext } from "@/shared/backend/workspace-request-context";
import { mockAdministrationActionRequest } from "@/shared/testing/workspace-action-request.test-utils";

const { access } = await mockAdministrationActionRequest({
  administrator: "campaign-operations-rpc",
  referer: "https://deskohub.test/en-US/admin",
});

const revalidatePath = mock((_path: string) => undefined);
mock.module("next/cache", () => ({
  ...nextCache,
  revalidatePath,
  revalidateTag: () => undefined,
}));

const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  administrationBackend: Effect.succeed({
    transport: "rpc",
    preview: undefined,
  }),
}));

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type CampaignsClient = Pick<
  RpcClient,
  | "runCampaignOperation"
  | "listPublishedCampaignEmails"
  | "listAudienceDiscountGroups"
>;
type RemotePayload = Parameters<CampaignsClient["runCampaignOperation"]>[0];

let remoteResult: Effect.Effect<
  typeof CampaignOperationAnswer.Type,
  CallerForbidden | Error
> = Effect.die("unset");
let remoteEmails: ReturnType<CampaignsClient["listPublishedCampaignEmails"]> =
  Effect.succeed([]);
let remoteGroups: ReturnType<CampaignsClient["listAudienceDiscountGroups"]> =
  Effect.succeed([]);
const remoteCalls = mock((_payload: RemotePayload) => remoteResult);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: CampaignsClient) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      runCampaignOperation: (payload) =>
        Effect.suspend(() => remoteCalls(payload)),
      listPublishedCampaignEmails: () => Effect.suspend(() => remoteEmails),
      listAudienceDiscountGroups: () => Effect.suspend(() => remoteGroups),
    }),
}));

const { runCampaignOperation } = await import("./campaign-operations.actions");
const { CampaignOperations } = await import(
  "../backend/campaign-operations.service"
);
const {
  loadAudienceDiscountGroups,
  loadPublishedCampaignEmails,
  remoteCampaignOperations,
} = await import("./campaign-operations-transport.server");

const campaignId = "019a7c1e-5b2d-7f3a-9c4e-2d8b6a1f0e37";
const audienceId = "019a7c1e-6c3e-7a4b-8d5f-3e9c7b2a1f48";

const run = {
  runId: "run-1",
  campaignId,
  versionNumber: 2,
  customerId: "customer-1",
  customerName: null,
  customerEmail: null,
  customerProfileStatus: "not-found",
  triggerKind: "schedule",
  triggerAt: "2026-11-30T10:00:00Z",
  state: "ended",
  phase: null,
  stepId: "send-1",
  dueAt: null,
  outcome: null,
  outcomeReason: null,
  sendId: null,
  startedAt: "2026-11-30T10:00:00Z",
  endedAt: null,
  customerLifecycle: "deleted",
};

/** One page read through the remote port, as a loader runs it. */
const listRuns = () =>
  requestLocaleScope.runWithLocale("en-US", () =>
    Effect.runPromise(
      CampaignOperations.use((operations) =>
        operations.invoke("listAutomationRuns", { campaignId })
      ).pipe(
        Effect.provide(remoteCampaignOperations),
        Effect.provideService(CurrentAdministrator, {
          accountId: customerAccountIdSchema.make("synthetic-admin"),
          email: testEmailAddress("campaign-operations-rpc"),
        }),
        Effect.result,
        withWorkspaceRequestContext(
          new Headers({ referer: "https://deskohub.test/en-US/admin" })
        )
      )
    )
  );

beforeEach(() => {
  access.set("administrator");
  remoteCalls.mockClear();
  revalidatePath.mockClear();
});

describe("campaign operations over the Workspace backend", () => {
  test("runs a mutation remotely and refreshes the campaign pages", async () => {
    remoteResult = Effect.succeed({
      _tag: "Success",
      output: { id: audienceId },
    });

    const result = await runCampaignOperation({
      operation: "deleteCampaignAudience",
      input: { audienceId },
    });

    expect(remoteCalls).toHaveBeenCalledWith({
      operation: "deleteCampaignAudience",
      input: { audienceId },
    });
    expect(result?.data).toEqual({
      _tag: "Success",
      output: { id: audienceId },
    });
    expect(revalidatePath).toHaveBeenCalled();
  });

  test("words the backend's port failure as the local one", async () => {
    remoteResult = Effect.succeed({
      _tag: "Failure",
      error: {
        _tag: "OperationConflict",
        code: "automation-not-active",
        message: "The automation isn't active.",
      },
    });

    const result = await runCampaignOperation({
      operation: "pauseAutomation",
      input: { campaignId },
    });

    expect(result?.data).toMatchObject({
      _tag: "Failure",
      category: "OperationConflict",
      code: "automation-not-active",
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  test("answers a backend refusal as administrator-required", async () => {
    remoteResult = Effect.fail(new CallerForbidden());

    const result = await runCampaignOperation({
      operation: "listCampaignAudiences",
      input: {},
    });

    expect(result?.data).toMatchObject({
      _tag: "Failure",
      category: "OperationUnauthorized",
      code: "administrator-required",
    });
  });

  test("answers an outage as unavailable", async () => {
    remoteResult = Effect.fail(new Error("synthetic outage"));

    const result = await runCampaignOperation({
      operation: "listCampaignAudiences",
      input: {},
    });

    expect(result?.data).toMatchObject({
      _tag: "Failure",
      category: "OperationUnavailable",
      code: "backend-unavailable",
    });
  });

  test("refuses a website non-administrator before calling the backend", async () => {
    access.set("not-administrator");

    await runCampaignOperation({
      operation: "listCampaignAudiences",
      input: {},
    });

    expect(remoteCalls).not.toHaveBeenCalled();
  });
});

describe("campaign page loads over the Workspace backend", () => {
  test("decodes a run page with each customer's lifecycle", async () => {
    remoteResult = Effect.succeed({
      _tag: "Success",
      output: { runs: [run], nextCursor: null },
    });

    expect(await listRuns()).toMatchObject({
      success: { runs: [{ runId: "run-1", customerLifecycle: "deleted" }] },
    });
    expect(remoteCalls).toHaveBeenCalledWith({
      operation: "listAutomationRuns",
      input: { campaignId },
    });
  });

  test("fails with the port's own error class", async () => {
    remoteResult = Effect.succeed({
      _tag: "Failure",
      error: {
        _tag: "OperationNotFound",
        code: "campaign-not-found",
        message: "The campaign doesn't exist.",
      },
    });

    const result = await listRuns();

    expect(result).toMatchObject({ failure: { code: "campaign-not-found" } });
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(
      OperationNotFound
    );
  });

  test("answers an output that doesn't match the operation as unavailable", async () => {
    remoteResult = Effect.succeed({
      _tag: "Success",
      output: { runs: "none" },
    });

    expect(await listRuns()).toMatchObject({
      failure: { _tag: "OperationUnavailable", code: "backend-unavailable" },
    });
  });
});

/** Runs one composer or audience lookup as a page in this request. */
const lookUp = <A, E>(lookup: Effect.Effect<A, E>) =>
  Effect.runPromise(
    lookup.pipe(
      Effect.result,
      withWorkspaceRequestContext(
        new Headers({ referer: "https://deskohub.test/en-US/admin" })
      )
    )
  );

describe("composer and audience lookups over the Workspace backend", () => {
  test("decodes the published emails the backend lists", async () => {
    remoteEmails = Effect.succeed([
      {
        emailId: "email-1",
        title: "Synthetic newsletter",
        purpose: "marketing",
        locales: ["cs-CZ"],
        compatibleWithOnce: true,
        compatibleWithAutomated: false,
        requiredTriggers: ["entry-pack-expiring"],
      },
    ]);

    expect(await lookUp(loadPublishedCampaignEmails("en-US"))).toMatchObject({
      success: [{ emailId: "email-1", locales: ["cs-CZ"] }],
    });
  });

  test("reads an email without a purpose as marketing, all an older backend lists", async () => {
    remoteEmails = Effect.succeed([
      {
        emailId: "email-1",
        title: "Synthetic newsletter",
        locales: ["cs-CZ"],
        compatibleWithOnce: true,
        compatibleWithAutomated: false,
        requiredTriggers: [],
      },
    ]);

    expect(await lookUp(loadPublishedCampaignEmails("en-US"))).toMatchObject({
      success: [{ emailId: "email-1", purpose: "marketing" }],
    });
  });

  test("refuses published emails whose literals the website doesn't know", async () => {
    remoteEmails = Effect.succeed([
      {
        emailId: "email-1",
        title: "Synthetic newsletter",
        purpose: "marketing",
        locales: ["xx-XX"],
        compatibleWithOnce: true,
        compatibleWithAutomated: false,
        requiredTriggers: [],
      },
    ]);

    expect(await lookUp(loadPublishedCampaignEmails("en-US"))).toMatchObject({
      _tag: "Failure",
    });
  });

  test("answers a backend refusal of the published emails as unauthorized", async () => {
    remoteEmails = Effect.fail(new CallerForbidden());

    expect(await lookUp(loadPublishedCampaignEmails("en-US"))).toMatchObject({
      failure: { _tag: "AdministratorUnauthorizedError" },
    });
  });

  test("returns the discount groups the backend reads from Dotypos", async () => {
    remoteGroups = Effect.succeed([{ id: "12", name: null }]);

    expect(await lookUp(loadAudienceDiscountGroups("en-US"))).toMatchObject({
      success: [{ id: "12", name: null }],
    });
  });
});
