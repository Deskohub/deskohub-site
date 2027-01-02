import { randomBytes } from "node:crypto";
import {
  DotyposCustomerIdSchema,
  DotyposCustomerSchema,
  DotyposDiscountGroupSchema,
  DotyposService,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  campaignAudienceIdSchema,
  campaignIdSchema,
} from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import {
  AdminCampaignsRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import type { WorkspaceDatabase } from "../../db/database.service";
import {
  makeRecordingWorkspaceDatabase,
  rowValues,
} from "../../db/recording-database.test-utils";
import { emailCampaignAudiences, emailCampaigns } from "../../db/schema";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import { previewTaskPublication } from "../../shared/backend/queue/preview-task-publication";
import {
  PreviewExternalProviders,
  previewExternalProviders,
} from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import {
  bindingFor,
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "../../shared/preview-runtime.test-utils";
import { capturedCloudLog } from "../../shared/testing/cloud-log-fixtures";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { WorkspaceSessionAuthority } from "../account/auth/rpc-session";
import type { HostFeatureFlagSources } from "../feature-flags/backend/host-feature-flag-sources";
import { StandaloneHostFeatureFlagSources } from "../feature-flags/backend/standalone-feature-flag-sources";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { AdminCampaignsRpcHandlers } from "./admin-campaigns-rpc-handlers";

/** Who every call runs as. */
export const administrator = {
  id: customerAccountIdSchema.make("synthetic-campaign-admin"),
  email: testEmailAddress("campaign-providers"),
};

export const customerId = DotyposCustomerIdSchema.make("synthetic-recipient");
export const recipientEmail = testEmailAddress("campaign-recipient");

export const audience: Omit<
  typeof emailCampaignAudiences.$inferSelect,
  "createdAt" | "updatedAt"
> = {
  id: campaignAudienceIdSchema.make("0199a6f0-0000-7000-8000-00000000000a"),
  title: "Everyone",
  filter: { _tag: "Group", operator: "and", filters: [] },
  archivedAt: null,
};

export const campaign: Omit<
  typeof emailCampaigns.$inferSelect,
  "createdAt" | "updatedAt"
> = {
  id: campaignIdSchema.make("0199a6f0-0000-7000-8000-00000000000c"),
  title: "Synthetic newsletter",
  emailId: null,
  purpose: "marketing",
  templateKey: "workspace",
  content: {},
  audienceId: audience.id,
  delivery: "once",
  status: "draft",
};

/** Ordinary provider settings no installed preview may read. */
export const ordinaryProviderSettings: Settings = {
  DOTYPOS_API_URL: "https://ordinary-dotypos.invalid",
  DOTYPOS_BRANCH_ID: "synthetic-branch",
  DOTYPOS_CLIENT_ID: "synthetic-client",
  DOTYPOS_CLIENT_SECRET: "synthetic-secret",
  DOTYPOS_CLOUD_ID: "synthetic-cloud",
  DOTYPOS_EMPLOYEE_ID: "synthetic-employee",
  DOTYPOS_REFRESH_TOKEN: "synthetic-refresh",
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: testEmailAddress("ordinary-calendar"),
  GOOGLE_CALENDAR_PRIVATE_KEY: "synthetic-private-key",
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "ordinary-limitations",
  GOOGLE_CALENDAR_SALES_ID: "ordinary-sales",
};

/**
 * What campaign sending needs besides customers. Without an email provider
 * key every message would go to Console.
 */
export const sendingSettings: Settings = {
  BETTER_AUTH_SECRETS: `1:${randomBytes(32).toString("base64url")}`,
  WORKSPACE_DEPLOYMENT_STAGE: "development",
};

/** One started run of the campaign, in the run log's column order. */
const runRow = [
  "0199a6f0-0000-7000-8000-00000000000e",
  campaign.id,
  1,
  customerId,
  "schedule",
  "2026-12-01T10:00:00.000000Z",
  "active",
  "ready",
  "send-1",
  null,
  null,
  null,
  null,
  "2026-12-01T10:00:00.000000Z",
  null,
];

/** Answers each statement the campaign reads and writes make, by its table. */
const campaignRows =
  (granted: boolean) =>
  (sql: string): readonly unknown[] => {
    const at = Temporal.Instant.from("2026-12-01T10:00:00Z");
    const timestamps = { createdAt: at, updatedAt: at };
    if (sql.includes('from "account_role_grants"'))
      return granted ? [[administrator.id]] : [];
    if (sql.startsWith('insert into "administration_actions"'))
      return [["synthetic-action"]];
    if (sql.includes('from "email_campaign_automation_runs"'))
      return sql.includes("group by")
        ? [["send-1", "active", null, null, 1]]
        : [runRow];
    if (/^select "email_campaigns"."delivery"/.test(sql))
      return [["automated", null]];
    if (sql.startsWith('select "archived_at"::text, "filter"'))
      return [[null, audience.filter]];
    if (
      /^(select "id", "title", "filter"|insert into "email_campaign_audiences"|update "email_campaign_audiences")/.test(
        sql
      )
    )
      return [
        rowValues(emailCampaignAudiences, { ...audience, ...timestamps }),
      ];
    if (
      sql.startsWith('insert into "email_campaigns"') ||
      /^select "id", "title", "email_id".*from "email_campaigns"/s.test(sql)
    )
      return [rowValues(emailCampaigns, { ...campaign, ...timestamps })];
    if (/^select "dotypos_customer_id" from/.test(sql)) return [[customerId]];
    return [];
  };

type Host = {
  readonly layer: Layer.Layer<never>;
  readonly settings: Settings;
};

const runtime = runtimeFor(1878, "api");
const installedSettings = {
  ...ordinaryProviderSettings,
  ...sendingSettings,
  ...runtimeSettingsFor(runtime),
  WORKSPACE_PUBLIC_ORIGIN: "https://campaigns-preview.vercel.app",
};

/** An installed preview API with exactly `external` verified for it. */
export const installedHost = (
  external: {
    readonly dotypos?: Layer.Layer<DotyposService, unknown>;
  } = {},
  settings: Settings = installedSettings
): Host => ({
  layer: previewExternalProviders({
    binding: bindingFor(runtime),
    role: "api",
    ...external,
  }),
  settings,
});

/** Every installed host whose Dotypos capability is missing or unusable. */
export const hostsWithoutDotypos = (
  dotypos: Layer.Layer<DotyposService>
): Readonly<Record<string, Host>> => ({
  "no capability": installedHost(),
  "a disabled installation": {
    layer: previewExternalProviders(undefined),
    settings: installedSettings,
  },
  "a corrupt binding": {
    layer: previewExternalProviders({
      binding: new Uint8Array([1, 2, 3]),
      role: "api",
      dotypos,
    }),
    settings: installedSettings,
  },
  "a forged capability": {
    layer: Reflect.apply(Layer.succeed, undefined, [
      PreviewExternalProviders,
      { dotypos },
    ]),
    settings: installedSettings,
  },
  "another revision's binding": installedHost(
    { dotypos },
    { ...installedSettings, K_REVISION: "synthetic-other-revision" }
  ),
  "only a task publication": {
    layer: previewTaskPublication(undefined),
    settings: installedSettings,
  },
});

/** A Dotypos capability holding one reachable customer and one group. */
export const campaignDotypos = () => {
  const harness = makePreviewHarness("campaigns");
  const seeded = makeInMemoryDotypos({
    customers: [
      Schema.decodeSync(DotyposCustomerSchema)({
        id: customerId,
        _cloudId: "synthetic-cloud",
        firstName: "Alex",
        lastName: "Example",
        email: recipientEmail,
        points: null,
        flags: "0",
        display: true,
        deleted: false,
      }),
    ],
    discountGroups: Schema.decodeUnknownSync(
      Schema.Array(DotyposDiscountGroupSchema)
    )([{ id: "10", name: " Members ", deleted: false, discountPercent: "10" }]),
  });
  return {
    harness,
    customers: Layer.succeed(DotyposService, seeded.service),
  };
};

const makeClient = () => RpcTest.makeClient(AdminCampaignsRpcs);
type Client = Effect.Success<ReturnType<typeof makeClient>>;

/**
 * Calls the campaign handlers the Workspace API serves, behind their real
 * administrator gate, over a recorded database and the host's own settings.
 */
export const campaignApi = async (
  host: Host,
  {
    administrator: granted = true,
    database: suppliedDatabase,
    featureFlags = StandaloneHostFeatureFlagSources,
  }: {
    readonly administrator?: boolean;
    readonly database?: Layer.Layer<WorkspaceDatabase>;
    readonly featureFlags?: Layer.Layer<HostFeatureFlagSources>;
  } = {}
) => {
  const database = await makeRecordingWorkspaceDatabase(campaignRows(granted));
  const { observedConfigKeys, layer: settings } = observingConfig(
    host.settings
  );
  const log = capturedCloudLog();
  const session = CallerContextLive.pipe(
    Layer.provide(
      Layer.merge(
        Layer.succeed(WorkspaceSessionAuthority, {
          getSession: async () => ({
            user: {
              ...administrator,
              emailVerified: true,
              name: "Synthetic administrator",
              createdAt: new Date(0),
              updatedAt: new Date(0),
              deletionRequestedAt: null,
            },
          }),
        }),
        Layer.mock(ReviewAccounts)({
          isReviewAccount: () => Effect.succeed(false),
        })
      )
    )
  );
  const caller = layerCallerContextClient({
    correlationId: crypto.randomUUID(),
    locale: "en-US",
    clientAddress: Option.none(),
    userAgent: Option.none(),
    cookie: "__Secure-better-auth.session_token=synthetic-session",
  });
  const services = Layer.mergeAll(
    AdminCampaignsRpcHandlers,
    session,
    caller
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        suppliedDatabase ?? database.layer,
        ConfiguredCloudTasksPublisher,
        featureFlags,
        host.layer,
        settings,
        log.layer
      )
    )
  );
  const call = <A, E>(use: (client: Client) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      makeClient().pipe(
        Effect.flatMap((client) => use(client).pipe(Effect.result)),
        Effect.scoped,
        Effect.provide(services)
      )
    );
  const run = (operation: string, input: Schema.Json = {}) =>
    call((client) =>
      client["AdminCampaigns.runOperation"]({ operation, input })
    );
  return { call, run, database, observedConfigKeys, log };
};
