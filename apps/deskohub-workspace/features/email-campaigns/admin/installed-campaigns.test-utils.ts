import type {
  DotyposDiscountGroup,
  DotyposDiscountGroupSchema,
  DotyposReadFailure,
} from "@deskohub/dotypos";
import type { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AdministrationCampaignAudienceId,
  type AdministrationCampaignAudienceType,
  type AdministrationCampaignDetailType,
  type AdministrationCampaignEditorContentType,
  AdministrationCampaignId,
  AdministrationCampaignSendId,
  type AdministrationCampaignSendStatusType,
  type AdministrationCampaignSummaryType,
  AdministrationDotyposCustomerId,
  type AdministrationOperationError,
  AutomationFlow,
  AutomationVersionDetail,
  type CampaignOperationName,
  type CampaignOperations as CampaignOperationRegistry,
  CliMutationRequestId,
  CurrentAdministrationCaller,
  EmailId,
  type OperationInput,
} from "@deskohub/workspace-admin-api";
import type { adminCampaignsRpcHandlersOver } from "@deskohub/workspace-backend/features/email-campaigns/admin-campaigns-rpc-handlers";
import type {
  PublishedCampaignEmail,
  PublishedCampaignEmails,
} from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-composer-options";
import type { CampaignOperationAnswers } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-operation-wire";
import type {
  CampaignOperations,
  ICampaignOperations,
} from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-operations.service";
import type { OperationRequestLedger } from "@deskohub/workspace-backend/features/email-campaigns/backend/operation-request-ledger.service";
import type {
  AdministratorSessionOptions,
  recordAdministratorAccess,
} from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import {
  backendRevisionHeader,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  AdminCampaignsRpcs,
  AdministrationAccessRpcs,
  Caller,
  type CampaignOperationAnswer,
  type PublishedCampaignEmailEntry,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Logger, Option, Schema } from "effect";
import { RpcServer } from "effect/rpc";
import {
  type administrationHeaders,
  administrationPreviewFixtures,
  serveAdministrationApi,
} from "@/features/administration/installed-administration.test-utils";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import { campaignBodyFormatVersion } from "../body/campaign-body-document";
import {
  activeVersionFixture,
  automationDetailFixture,
  automationFlowFixture,
} from "./automation/activation/automation-detail.test-utils";
import { automationDryRunFixture } from "./automation/activation/automation-dry-run.test-utils";
import {
  automationEngineHealthFixture,
  automationRunDetailFixture,
  automationRunFixture,
  automationRunStatsFixture,
} from "./automation/run-log/automation-run.test-utils";

const syntheticSessionCookie =
  "__Secure-better-auth.session_token=synthetic-installed-campaigns-session";

export const syntheticAdminUser = {
  id: "synthetic-installed-campaigns-admin",
  email: testEmailAddress("installed-campaigns-admin"),
  emailVerified: true,
  name: "Synthetic Installed Campaigns Admin",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

export const syntheticIds = {
  onceDraft: AdministrationCampaignId.make("campaign-once-draft"),
  onceSent: AdministrationCampaignId.make("campaign-once-sent"),
  automated: AdministrationCampaignId.make("campaign-automated"),
  audienceActive: AdministrationCampaignAudienceId.make("audience-active"),
  audienceArchived: AdministrationCampaignAudienceId.make("audience-archived"),
  sendId: AdministrationCampaignSendId.make("send-installed-1"),
  emailId: EmailId.make("email-library-1"),
  customerId: AdministrationDotyposCustomerId.make("101"),
  requestId: CliMutationRequestId.make("019a7c1e-5b2d-7f3a-9c4e-2d8b6a1f0e37"),
};

export const sampleBodyDocument = {
  formatVersion: campaignBodyFormatVersion,
  doc: {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "Synthetic installed preview body." }],
      },
    ],
  },
} as const;

export const makeCampaignTenantFixtures = (
  tenantTag: string,
  discountGroup: typeof DotyposDiscountGroupSchema
) => {
  const audienceActive: AdministrationCampaignAudienceType = {
    id: syntheticIds.audienceActive,
    title: `${tenantTag} Czech regulars`,
    filter: {
      _tag: "Condition",
      attribute: "locale",
      operator: "anyOf",
      value: ["cs-CZ"],
    },
    archivedAt: null,
    createdAt: "2026-10-01T08:00:00Z",
    updatedAt: "2026-10-02T08:00:00Z",
  };

  const audienceArchived: AdministrationCampaignAudienceType = {
    id: syntheticIds.audienceArchived,
    title: `${tenantTag} Retired audience`,
    filter: {
      _tag: "Condition",
      attribute: "hasAccount",
      operator: "is",
      value: true,
    },
    archivedAt: "2026-10-03T08:00:00Z",
    createdAt: "2026-10-01T08:00:00Z",
    updatedAt: "2026-10-03T08:00:00Z",
  };

  const onceDraft: AdministrationCampaignDetailType = {
    id: syntheticIds.onceDraft,
    title: `${tenantTag} Autumn draft`,
    purpose: "marketing",
    templateKey: "workspace",
    delivery: "once",
    status: "draft",
    audienceId: audienceActive.id,
    locales: ["cs-CZ"],
    createdAt: "2026-10-01T08:00:00Z",
    updatedAt: "2026-10-05T08:00:00Z",
    content: {
      "cs-CZ": {
        subject: `${tenantTag} Podzim`,
        preheader: `${tenantTag} Novinky`,
        bodyMarkdown: `Synthetic ${tenantTag} markdown.`,
      },
    },
  };

  const onceSent: AdministrationCampaignDetailType = {
    ...onceDraft,
    id: syntheticIds.onceSent,
    title: `${tenantTag} Sent newsletter`,
    status: "sent",
    locales: ["cs-CZ", "en-US"],
    content: {
      "cs-CZ": {
        subject: `${tenantTag} Odesláno`,
        preheader: `${tenantTag} Preheader CS`,
        bodyMarkdown: `Synthetic ${tenantTag} CS.`,
      },
      "en-US": {
        subject: `${tenantTag} Sent`,
        preheader: `${tenantTag} Preheader EN`,
        bodyMarkdown: `Synthetic ${tenantTag} EN.`,
      },
    },
  };

  const automatedDetail: AdministrationCampaignDetailType = {
    id: syntheticIds.automated,
    title: `${tenantTag} Welcome automation`,
    purpose: "marketing",
    templateKey: "workspace",
    delivery: "automated",
    status: "active",
    audienceId: audienceActive.id,
    locales: ["cs-CZ"],
    createdAt: "2026-10-01T08:00:00Z",
    updatedAt: "2026-10-06T08:00:00Z",
    content: {
      "cs-CZ": {
        subject: `${tenantTag} Vítejte`,
        preheader: `${tenantTag} Automatizace`,
        bodyMarkdown: `Synthetic ${tenantTag} automation.`,
      },
    },
  };

  const editorContent: AdministrationCampaignEditorContentType = {
    id: onceDraft.id,
    title: onceDraft.title,
    purpose: onceDraft.purpose,
    templateKey: onceDraft.templateKey,
    delivery: "once",
    status: "draft",
    audienceId: onceDraft.audienceId,
    locales: ["cs-CZ"],
    createdAt: onceDraft.createdAt,
    updatedAt: onceDraft.updatedAt,
    content: {
      "cs-CZ": {
        subject: `${tenantTag} Podzim`,
        preheader: `${tenantTag} Novinky`,
        bodyDocument: sampleBodyDocument,
      },
    },
  };

  const summaries: readonly AdministrationCampaignSummaryType[] = [
    onceDraft,
    onceSent,
    automatedDetail,
  ].map(({ content: _content, ...summary }) => summary);

  const send: AdministrationCampaignSendStatusType = {
    sendId: syntheticIds.sendId,
    createdAt: "2026-10-05T10:00:00Z",
    completedAt: "2026-10-05T10:01:00Z",
    audienceId: audienceActive.id,
    audienceFilter: audienceActive.filter,
    counts: {
      pending: 0,
      sent: 1,
      delivered: 0,
      bounced: 0,
      complained: 0,
      failed: 0,
      unconfirmed: 0,
      skipped: 0,
    },
    recipients: [],
  };

  const recipientPreview = {
    campaignTitle: onceDraft.title,
    campaignPurpose: onceDraft.purpose,
    audienceTitle: audienceActive.title,
    totalRecipients: 1,
    locales: onceDraft.locales,
    previewToken: null,
    recipients: [
      {
        customerId: syntheticIds.customerId,
        locale: "cs-CZ" as const,
        email: testEmailAddress(`${tenantTag.toLowerCase()}-recipient`),
      },
    ],
    exclusions: [],
    duplicates: [],
  };

  const publishedEmails: readonly PublishedCampaignEmail[] = [
    {
      emailId: syntheticIds.emailId,
      title: `${tenantTag} Reusable announcement`,
      purpose: "marketing",
      locales: ["cs-CZ", "en-US"],
      compatibleWithOnce: true,
      compatibleWithAutomated: true,
      requiredTriggers: [],
    },
  ];

  const discountGroups: readonly DotyposDiscountGroup[] =
    Schema.decodeUnknownSync(Schema.Array(discountGroup))([
      {
        id: "20",
        name: `${tenantTag} VIP`,
        deleted: false,
        discountPercent: "15",
      },
      { id: "10", name: "   ", deleted: false, discountPercent: null },
    ]);

  const flow = automationFlowFixture({
    trigger: { _tag: "Schedule", calendar: { minutes: [0], hours: [9] } },
    steps: [
      {
        _tag: "Condition",
        id: "check",
        filter: {
          _tag: "InAudience",
          audienceId: audienceArchived.id,
          operator: "in",
        },
      },
      {
        _tag: "Wait",
        id: "wait-calendar",
        wait: { _tag: "Calendar", expression: { hours: [10] } },
      },
      { _tag: "Send", id: "send" },
    ],
  });

  const automation = automationDetailFixture({
    campaignId: automatedDetail.id,
    status: "active",
    flow: Schema.encodeSync(AutomationFlow)(flow),
    activation: {
      _tag: "Ready",
      previewId: "preview-installed-1",
      draftHash: `hash-${tenantTag}`,
    },
  });

  const dryRun = automationDryRunFixture({
    previewId: "preview-installed-1",
    campaignId: automatedDetail.id,
  });

  const versionSummary = {
    ...activeVersionFixture(1),
    campaignId: automatedDetail.id,
  };

  const versionDetail = Schema.decodeUnknownSync(AutomationVersionDetail)({
    ...versionSummary,
    flow: Schema.encodeSync(AutomationFlow)(flow),
    purpose: automatedDetail.purpose,
    templateKey: automatedDetail.templateKey,
    content: automatedDetail.content,
    audienceFilter: audienceActive.filter,
  });

  const runSummary = automationRunFixture({
    runId: "run-installed-1",
    campaignId: automatedDetail.id,
    versionNumber: 1,
    customerLifecycle: "active",
  });

  const runDetail = automationRunDetailFixture({
    runId: "run-installed-1",
    campaignId: automatedDetail.id,
    versionNumber: 1,
    customerLifecycle: "active",
    timeline: [
      {
        sequence: 1,
        kind: "condition-failed",
        at: "2026-10-05T09:05:00.000Z",
        stepId: "check",
        detail: {},
      },
    ],
  });

  const calendarPreview = {
    description: `${tenantTag} every day at 09:00`,
    nextStarts: ["2026-11-06T08:00:00.000Z"],
    frequency: { maxFiresPerHour: 1, firesMoreThanHourly: false },
  };

  return {
    tenantTag,
    audienceActive,
    audienceArchived,
    audiences: [audienceActive, audienceArchived] as const,
    onceDraft,
    onceSent,
    automatedDetail,
    editorContent,
    summaries,
    send,
    recipientPreview,
    publishedEmails,
    discountGroups,
    flow,
    automation,
    dryRun,
    versionSummary,
    versionDetail,
    runSummary,
    runDetail,
    runStats: automationRunStatsFixture(),
    engineHealth: automationEngineHealthFixture(),
    calendarPreview,
    testSendInbox: testEmailAddress(`${tenantTag.toLowerCase()}-inbox`),
  };
};

interface RecordedCampaignOperationCall {
  readonly operation: CampaignOperationName;
  readonly input: OperationInput<
    CampaignOperationRegistry[CampaignOperationName]
  >;
  readonly actor?: string;
  readonly locale?: string;
}

export type OperationOverrides = {
  readonly [Name in CampaignOperationName]?: (
    input: OperationInput<CampaignOperationRegistry[Name]>
  ) => Effect.Effect<
    CampaignOperationAnswers[Name],
    AdministrationOperationError
  >;
};

export const recordingCampaignPort = (
  operations: typeof CampaignOperations,
  fixtures: ReturnType<typeof makeCampaignTenantFixtures>,
  overrides: OperationOverrides = {}
) => {
  const calls: RecordedCampaignOperationCall[] = [];
  const handlers: OperationOverrides = {
    listCampaigns: () => Effect.succeed(fixtures.summaries),
    listCampaignAudiences: () => Effect.succeed(fixtures.audiences),
    getCampaign: ({ campaignId }) => {
      if (campaignId === fixtures.onceSent.id)
        return Effect.succeed(fixtures.onceSent);
      if (campaignId === fixtures.automatedDetail.id)
        return Effect.succeed(fixtures.automatedDetail);
      return Effect.succeed(fixtures.onceDraft);
    },
    getCampaignEditorContent: ({ campaignId }) =>
      Effect.succeed(
        campaignId === fixtures.automatedDetail.id
          ? {
              ...fixtures.editorContent,
              id: fixtures.automatedDetail.id,
              title: fixtures.automatedDetail.title,
              delivery: "automated",
              status: "active",
            }
          : fixtures.editorContent
      ),
    getCampaignAudience: ({ audienceId }) =>
      Effect.succeed(
        audienceId === fixtures.audienceArchived.id
          ? fixtures.audienceArchived
          : fixtures.audienceActive
      ),
    listCampaignTemplates: () =>
      Effect.succeed([
        {
          key: "workspace",
          name: `${fixtures.tenantTag} Workspace`,
          description: "Default workspace template",
        },
      ]),
    previewCampaignTemplate: ({ preview }) =>
      Effect.succeed({
        subject: `${fixtures.tenantTag} preview ${preview.locale}`,
        preheader: `${fixtures.tenantTag} preheader`,
        html: `<p data-tenant="${fixtures.tenantTag}">${preview._tag}:${preview.locale}</p>`,
        text: `${fixtures.tenantTag} text`,
      }),
    getCampaignSettings: () =>
      Effect.succeed({ testSendInbox: fixtures.testSendInbox }),
    previewCampaignRecipients: () => Effect.succeed(fixtures.recipientPreview),
    getCampaignSendStatus: () => Effect.succeed({ send: fixtures.send }),
    createCampaign: () => Effect.succeed(fixtures.onceDraft),
    updateCampaign: () => Effect.succeed(fixtures.onceDraft),
    duplicateCampaign: () => Effect.succeed(fixtures.onceDraft),
    deleteCampaign: () => Effect.succeed({ id: fixtures.onceDraft.id }),
    createCampaignAudience: () => Effect.succeed(fixtures.audienceActive),
    updateCampaignAudience: () => Effect.succeed(fixtures.audienceActive),
    archiveCampaignAudience: () => Effect.succeed(fixtures.audienceActive),
    unarchiveCampaignAudience: () => Effect.succeed(fixtures.audienceActive),
    deleteCampaignAudience: () =>
      Effect.succeed({ id: fixtures.audienceActive.id }),
    getAutomation: () => Effect.succeed(fixtures.automation),
    updateAutomationFlow: () => Effect.succeed(fixtures.automation),
    getAutomationDryRun: () => Effect.succeed(fixtures.dryRun),
    listAutomationVersions: () => Effect.succeed([fixtures.versionSummary]),
    getAutomationVersion: () => Effect.succeed(fixtures.versionDetail),
    getAutomationRunStats: () => Effect.succeed(fixtures.runStats),
    listAutomationRuns: () =>
      Effect.succeed({ runs: [fixtures.runSummary], nextCursor: null }),
    getAutomationRun: () => Effect.succeed(fixtures.runDetail),
    previewCalendarExpression: () => Effect.succeed(fixtures.calendarPreview),
    getAutomationEngineHealth: () => Effect.succeed(fixtures.engineHealth),
    ...overrides,
  };

  const invoke: ICampaignOperations["invoke"] = <
    Name extends CampaignOperationName,
  >(
    name: Name,
    input: OperationInput<CampaignOperationRegistry[Name]>
  ): Effect.Effect<
    CampaignOperationAnswers[Name],
    AdministrationOperationError
  > =>
    Effect.gen(function* () {
      const caller = yield* Effect.serviceOption(Caller);
      const administrator = yield* Effect.serviceOption(
        CurrentAdministrationCaller
      );
      calls.push({
        operation: name,
        input,
        ...(Option.isSome(caller) && {
          locale: caller.value.locale,
          actor: Option.getOrUndefined(administrator)?.actor.accountId,
        }),
      });
      const handler = handlers[name];
      if (!handler) return yield* Effect.die(`Unexpected operation ${name}`);
      return yield* handler(input);
    });

  return {
    calls,
    layer: Layer.succeed(operations, { invoke }),
  };
};

export interface InstalledCampaignsOptions
  extends Partial<AdministratorSessionOptions> {
  readonly tenantTag?: string;
  readonly review?: boolean;
  readonly operations?: OperationOverrides;
  readonly publishedEmails?: PublishedCampaignEmails["Service"]["list"];
  readonly rawPublishedEmails?: readonly (typeof PublishedCampaignEmailEntry.Type)[];
  readonly rawOperationAnswer?: typeof CampaignOperationAnswer.Type;
  readonly discountGroups?: Effect.Effect<
    readonly DotyposDiscountGroup[],
    DotyposReadFailure
  >;
}

interface CampaignTestServices {
  readonly recordAdministratorAccess: typeof recordAdministratorAccess;
  readonly adminCampaignsRpcHandlersOver: typeof adminCampaignsRpcHandlersOver;
  readonly CampaignOperations: typeof CampaignOperations;
  readonly PublishedCampaignEmails: typeof PublishedCampaignEmails;
  readonly OperationRequestLedger: typeof OperationRequestLedger;
  readonly DotyposServiceMock: typeof DotyposServiceMock;
  readonly DotyposDiscountGroupSchema: typeof DotyposDiscountGroupSchema;
}
export const installedCampaignPreviews = (
  requestHeaders: ReturnType<typeof administrationHeaders>,
  {
    recordAdministratorAccess: createAccess,
    adminCampaignsRpcHandlersOver,
    CampaignOperations,
    PublishedCampaignEmails,
    OperationRequestLedger,
    DotyposServiceMock,
    DotyposDiscountGroupSchema,
  }: CampaignTestServices
) => {
  const { disposables, openAdministrationPreview } =
    administrationPreviewFixtures();

  const open = async (
    target: PreviewProofTarget,
    {
      tenantTag = "Own",
      review = false,
      operations: overrides,
      publishedEmails,
      rawPublishedEmails,
      rawOperationAnswer,
      discountGroups,
      ...session
    }: InstalledCampaignsOptions = {}
  ) => {
    const fixtures = makeCampaignTenantFixtures(
      tenantTag,
      DotyposDiscountGroupSchema
    );
    const access = createAccess({
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticAdminUser }
          : null,
      isReviewAccount: () => Effect.succeed(review),
      ...session,
    });
    const port = recordingCampaignPort(CampaignOperations, fixtures, overrides);
    const baseHandlers = adminCampaignsRpcHandlersOver({
      operations: Layer.merge(port.layer, OperationRequestLedger.unscoped),
      dotypos: DotyposServiceMock({
        getDiscountGroups: () =>
          discountGroups ?? Effect.succeed(fixtures.discountGroups),
      }),
      publishedEmails: Layer.succeed(PublishedCampaignEmails, {
        list: publishedEmails ?? Effect.succeed(fixtures.publishedEmails),
      }),
    });
    const rpcHandlers =
      rawPublishedEmails !== undefined || rawOperationAnswer !== undefined
        ? AdminCampaignsRpcs.toLayer(
            AdminCampaignsRpcs.of({
              "AdminCampaigns.runOperation": () =>
                rawOperationAnswer !== undefined
                  ? Effect.succeed(rawOperationAnswer)
                  : Effect.die("unexpected runOperation"),
              "AdminCampaigns.listPublishedEmails": () =>
                Effect.succeed(rawPublishedEmails ?? []),
              "AdminCampaigns.listDiscountGroups": () => Effect.succeed([]),
            })
          )
        : baseHandlers;
    const handlers = Layer.mergeAll(
      rpcHandlers,
      access.currentAccess,
      access.layer,
      WorkspaceRpcSerialization,
      Logger.layer([])
    );
    const answer = serveAdministrationApi(target, disposables, (path) =>
      RpcServer.layerHttp({
        group: AdminCampaignsRpcs.merge(AdministrationAccessRpcs),
        path,
        protocol: "http",
        disableFatalDefects: true,
      }).pipe(Layer.provide(handlers))
    );
    const posts: string[] = [];
    const preview = await openAdministrationPreview(target, {
      fixtures,
      actionLog: access.actionLog,
      calls: port.calls,
      forwardedCookies: access.forwardedCookies,
      grantLookups: access.grantLookups,
      posts,
      answer: async (request: Request) => {
        if (request.method === "POST") {
          const body = await request.clone().text();
          if (body.includes("AdminCampaigns.")) posts.push("AdminCampaigns");
        }
        return answer(request);
      },
    });
    return preview;
  };

  const run = <A>(
    preview: Pick<Awaited<ReturnType<typeof open>>, "session" | "origin">,
    use: () => Promise<A>,
    {
      cookie = syntheticSessionCookie,
      path = "/cs-CZ/admin/email-campaigns",
    }: { readonly cookie?: string | null; readonly path?: string } = {}
  ) =>
    withPreviewFrontendSession(
      preview.session,
      new Request(`${preview.origin}${path}`),
      () =>
        requestHeaders.run(
          new Headers({
            ...(cookie !== null && { cookie }),
            referer: `${preview.origin}${path}`,
            "x-deskohub-administration-path": path,
          }),
          use
        )
    );

  return { open, run };
};

export const previewTransportFailures = [
  ["HTTP 500", (_response: Response) => new Response("error", { status: 500 })],
  [
    "malformed body",
    (response: Response) =>
      new Response("{not-json", { status: 200, headers: response.headers }),
  ],
  [
    "mismatched revision header",
    (response: Response) => {
      const headers = new Headers(response.headers);
      headers.set(
        backendRevisionHeader,
        "0000000000000000000000000000000000000000"
      );
      return new Response(response.body, {
        status: response.status,
        headers,
      });
    },
  ],
  [
    "mismatched generation header",
    (response: Response) => {
      const headers = new Headers(response.headers);
      headers.set(previewGenerationHeader, "stale-generation");
      return new Response(response.body, {
        status: response.status,
        headers,
      });
    },
  ],
] as const;

export const breakPreviewAnswers = (
  preview: {
    readonly world: {
      readonly provider: { answer: (request: Request) => Promise<Response> };
    };
  },
  transform: (response: Response) => Response
) => {
  const original = preview.world.provider.answer;
  preview.world.provider.answer = async (request) =>
    transform(await original(request));
};
