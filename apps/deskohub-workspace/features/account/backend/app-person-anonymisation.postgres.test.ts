import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { randomBytes } from "node:crypto";
import { format } from "node:util";
import { PostHogProjectId } from "@deskohub/analytics-posthog/identifiers";
import { testEmailAddress } from "@deskohub/test-email";
import { analyticsPersonAnonymisations } from "@deskohub/workspace-backend/db/schema";
import { magicLinkDevelopmentLogCode } from "@deskohub/workspace-backend/features/account/auth/magic-link-policy";
import { AdminApiGateway } from "@deskohub/workspace-backend/features/admin-cli/admin-api-gateway";
import { AgentToolsGateway } from "@deskohub/workspace-backend/features/agent-tools/agent-tools-gateway";
import { WebMcpGateway } from "@deskohub/workspace-backend/features/agent-tools/web-mcp-gateway";
import {
  customerApiClientHeader,
  type RequestCustomerAccountDeletion,
  type SaveCustomerAnalyticsPreference,
} from "@deskohub/workspace-customer-api";
import {
  AccountRpcs,
  authGatewayScreeningHeader,
  EdgeGatewayRpcs,
  type HttpExchangeRequest,
  type HttpExchangeResponse,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { eq } from "drizzle-orm";
import {
  ConfigProvider,
  Context,
  Duration,
  Effect,
  Layer,
  ManagedRuntime,
  Option,
  Redacted,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { RpcTest } from "effect/rpc";
import { customerAccounts } from "@/db/schema";
import { authSession } from "@/db/schema/auth";
import { AnalyticsConsentLedger } from "@/features/legal/backend/analytics-consent-ledger";
import { PostHogPersonPrivacyConfig } from "@/shared/backend/config/posthog-person-privacy.config";
import { stubFetch } from "@/shared/testing/fetch-stub.test-utils";
import { makeMeetingPoint } from "@/shared/testing/overlapping-requests.test-utils";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { mockWorkspaceActionRequest } from "@/shared/testing/workspace-action-request.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { customerAccountIdSchema } from "../customer-account";

const testDatabase = await connectWorkspacePostgresTestDatabase();
const database = () => requireTestDatabase(testDatabase);
const origin = "http://localhost:3000";

const websiteRequest = await mockWorkspaceActionRequest();

/** Where a deletion waits at Cloudinary, with its account's lock held. */
let whileDeleting: Effect.Effect<void> = Effect.void;
const cloudinaryModule = await import(
  "@deskohub/workspace-backend/shared/cloudinary"
);
mock.module("@deskohub/workspace-backend/shared/cloudinary", () => ({
  ...cloudinaryModule,
  WorkspaceCloudinaryFromConfig: Layer.mock(cloudinaryModule.CloudinaryService)(
    {
      destroyAsset: () =>
        Effect.suspend(() => whileDeleting).pipe(
          Effect.as("not-found" as const)
        ),
      deleteResourcesByPublicIdPrefix: () => Effect.void,
    }
  ),
}));

const {
  AccountRpcHandlers,
  CallerContextLive,
  CustomerApiGatewayContainer,
  EdgeGatewayRpcHandlers,
  RequireCustomerLive,
  WorkspaceBackendLive,
} = await import("@deskohub/workspace-backend");
const { ContainerAuthGateway } = await import(
  "@deskohub/workspace-backend/features/account/auth/container-auth"
);

// Better Auth's hooks run outside the container's Layers, so the deletion
// reads its providers' settings from the process, as the container's does.
const containerProcess = {
  WORKSPACE_DEPLOYMENT_STAGE: "preview",
  WORKSPACE_PREVIEW_COMMIT_SHA: "synthetic-commit",
};
const processBefore = { ...process.env };
beforeAll(() => {
  Object.assign(process.env, containerProcess);
});

/** The API container's own Better Auth, customer API, and gateway handlers. */
const makeContainer = () =>
  ManagedRuntime.make(
    Layer.mergeAll(
      EdgeGatewayRpcHandlers,
      AccountRpcHandlers,
      CallerContextLive,
      RequireCustomerLive
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          CustomerApiGatewayContainer,
          Layer.succeedContext(
            Context.make(AgentToolsGateway, null).pipe(
              Context.add(AdminApiGateway, null),
              Context.add(WebMcpGateway, null)
            )
          )
        )
      ),
      Layer.provideMerge(WorkspaceBackendLive),
      Layer.provideMerge(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            DATABASE_URL: database().pool.options.connectionString,
            BETTER_AUTH_SECRETS: `1:${randomBytes(32).toString("base64url")}`,
            WORKSPACE_DEPLOYMENT_STAGE: "development",
            WORKSPACE_PUBLIC_ORIGIN: origin,
            VERCEL_ENV: "development",
            NODE_ENV: "development",
            CHECKOUT_PAY_STATE_KEYS: `test:${randomBytes(32).toString("base64url")}`,
            DOTYPOS_API_URL: "https://dotypos.example",
            DOTYPOS_BRANCH_ID: "branch",
            DOTYPOS_CLIENT_ID: "client",
            DOTYPOS_CLIENT_SECRET: "synthetic",
            DOTYPOS_CLOUD_ID: "cloud",
            DOTYPOS_EMPLOYEE_ID: "employee",
            DOTYPOS_REFRESH_TOKEN: "synthetic",
            NEXI_API_KEY: "synthetic",
            NEXI_API_ORIGIN: "https://xpaysandbox.nexigroup.com",
          })
        )
      )
    )
  );

let running: ReturnType<typeof makeContainer> | undefined;
const container = () => (running ??= makeContainer());

const caller = (cookie: string) =>
  layerCallerContextClient({
    correlationId: crypto.randomUUID(),
    locale: "en-US",
    clientAddress: Option.none(),
    userAgent: Option.none(),
    cookie,
  });

const sessionOf = ({ headers }: typeof HttpExchangeRequest.Type) =>
  headers.find(([name]) => name === "cookie")?.[1] ?? "";

/** What the container reported for each session's exchange, by session. */
const reported = new Map<
  string,
  (typeof HttpExchangeResponse.Type)["personAnonymisation"]
>();
/** Withholds the container's reply from the website, as a lost network hop. */
let replyLost = false;

const forwardToContainer = (exchange: typeof HttpExchangeRequest.Type) =>
  Effect.promise(() =>
    container().runPromise(
      RpcTest.makeClient(EdgeGatewayRpcs, { flatten: true }).pipe(
        Effect.flatMap((client) => client("EdgeGateway.forward", exchange)),
        Effect.scoped,
        Effect.provide(caller(sessionOf(exchange)))
      )
    )
  ).pipe(
    Effect.tap((response) =>
      Effect.sync(() =>
        reported.set(sessionOf(exchange), response.personAnonymisation)
      )
    ),
    Effect.flatMap((response) =>
      replyLost ? Effect.fail("lost reply" as const) : Effect.succeed(response)
    )
  );

const rpcClient = await import("@/shared/rpc/workspace-rpc-client.server");
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcClient,
  withWorkspaceRpcClient: <A, E>(
    _caller: Parameters<typeof rpcClient.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcClient.withWorkspaceRpcClient>[1],
    run: (client: {
      readonly forward: typeof forwardToContainer;
    }) => Effect.Effect<A, E>
  ) => run({ forward: forwardToContainer }),
}));

const { AnalyticsPersonAnonymisation } = await import(
  "./analytics-person-anonymisation"
);
const { forwardCustomerApi } = await import(
  "@/shared/rpc/customer-api-gateway.server"
);

/** The bodies of the requests PostHog received; it is never called. */
const postHogRequests: unknown[] = [];
const recordingPostHog = HttpClient.make((outgoing, url) =>
  Effect.sync(() => {
    expect(url.pathname).toEndWith("/persons/bulk_delete/");
    if (outgoing.body._tag === "Uint8Array") {
      postHogRequests.push(
        JSON.parse(new TextDecoder().decode(outgoing.body.body))
      );
    }
    return HttpClientResponse.fromWeb(
      outgoing,
      Response.json(
        {
          persons_found: 1,
          persons_deleted: 1,
          persons_queued_for_deletion: 0,
          events_queued_for_deletion: false,
          recordings_queued_for_deletion: false,
        },
        { status: 202 }
      )
    );
  })
);
const originalLive = AnalyticsPersonAnonymisation.Live;
if (testDatabase) {
  AnalyticsPersonAnonymisation.Live = AnalyticsPersonAnonymisation.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(PostHogPersonPrivacyConfig, {
          persons: Option.some({
            apiKey: Redacted.make("synthetic"),
            host: new URL("https://posthog.invalid"),
            projectId: PostHogProjectId.make("1044"),
            attemptTimeout: Duration.seconds(5),
          }),
        }),
        AnalyticsConsentLedger.Default.pipe(Layer.provide(testDatabase.layer)),
        Layer.succeed(HttpClient.HttpClient, recordingPostHog)
      )
    )
  );
}

/** No provider this suite doesn't stand in for may be reached. */
const outgoing = stubFetch(async () => {
  throw new Error("Unexpected outgoing request");
});

const consoleLines: string[] = [];
const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map(
  (method) =>
    spyOn(console, method).mockImplementation((...parts: unknown[]) => {
      consoleLines.push(format(...parts));
    })
);

afterAll(async () => {
  for (const name of Object.keys(containerProcess)) {
    if (processBefore[name] === undefined) delete process.env[name];
    else process.env[name] = processBefore[name];
  }
  AnalyticsPersonAnonymisation.Live = originalLive;
  outgoing.mockRestore();
  for (const spy of consoleSpies) spy.mockRestore();
  await running?.dispose();
});

beforeEach(() => {
  websiteRequest.reset();
  reported.clear();
  postHogRequests.length = 0;
  consoleLines.length = 0;
  replyLost = false;
  whileDeleting = Effect.void;
});

const decodeDelivery = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.Literal(magicLinkDevelopmentLogCode),
      recipient: Schema.String,
      url: Schema.String,
    })
  )
);

let signIns = 0;
/** Signs a new synthetic customer in through the container's Better Auth. */
const signIn = async (label: string) => {
  const email = testEmailAddress(`${label}-${crypto.randomUUID()}`);
  const auth = requireValue(
    await container().runPromise(ContainerAuthGateway),
    "container Better Auth"
  );
  signIns += 1;
  const headers = {
    host: new URL(origin).host,
    origin,
    // Sign-in is rate limited by address.
    "x-vercel-forwarded-for": `192.0.2.${signIns}`,
  };
  await auth.handler(
    new Request(`${origin}/api/auth/sign-in/magic-link`, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        [authGatewayScreeningHeader]: "pass",
      },
      body: JSON.stringify({ email }),
    })
  );
  const link = consoleLines
    .map((line) => decodeDelivery(line))
    .find((line) =>
      Option.exists(line, ({ recipient }) => recipient === email)
    );
  const verified = await auth.handler(
    new Request(
      Option.getOrThrow(requireValue(link, "captured magic link")).url,
      { headers }
    )
  );
  const cookie = requireValue(
    verified.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .find((value) => value?.includes("session_token=")),
    "session cookie"
  );
  const session = await auth.handler(
    new Request(`${origin}/api/auth/get-session`, {
      headers: { ...headers, cookie },
    })
  );
  const { user } = Schema.decodeUnknownSync(
    Schema.Struct({ user: Schema.Struct({ id: customerAccountIdSchema }) })
  )(await session.json());
  return { accountId: user.id, cookie };
};
type Customer = Awaited<ReturnType<typeof signIn>>;

/** Sends the app's request to the website, which forwards it. */
const fromApp = async (
  { cookie }: Customer,
  method: "POST" | "PUT",
  path: string,
  payload:
    | typeof RequestCustomerAccountDeletion.Type
    | typeof SaveCustomerAnalyticsPreference.Type
) => {
  const response = await Effect.runPromise(
    forwardCustomerApi(
      new Request(`${origin}/api/customer/account${path}`, {
        method,
        headers: {
          cookie,
          "content-type": "application/json",
          [customerApiClientHeader.name]: customerApiClientHeader.value,
        },
        body: JSON.stringify(payload),
      }),
      async () => {
        throw new Error("The request must reach the container");
      }
    ).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            VERCEL_ENV: "production",
            WORKSPACE_CUSTOMER_API_TRANSPORT: "rpc",
          })
        )
      )
    )
  );
  return { status: response.status, body: await response.text() };
};
const deleteAccount = (customer: Customer) =>
  fromApp(customer, "POST", "/deletion", { confirmed: true });
const chooseAnalytics = (customer: Customer, granted: boolean) =>
  fromApp(customer, "PUT", "/analytics-preference", {
    granted,
    locale: "en-US",
  });

/** Runs what the website scheduled for after its responses. */
const sendResponses = async () => {
  for (const [callback] of websiteRequest.after.mock.calls) await callback();
};
const keepingEvents = ({ accountId }: Customer) => ({
  distinct_ids: [`workspace-account:${accountId}`],
  delete_events: false,
  delete_recordings: false,
});
const logLines = (code: string) =>
  consoleLines.filter((line) => line.includes(code));

describe.skipIf(!testDatabase)(
  "the PostHog person of an app customer, from the app's request to PostHog",
  () => {
    test("is deleted, with its events kept, after the app deletes the account", async () => {
      const customer = await signIn("app-deletion");
      const answer = await deleteAccount(customer);

      expect(answer).toEqual({ status: 200, body: '{"status":"deleted"}' });
      const [account] = await Effect.runPromise(
        database()
          .db.select({ deletedAt: customerAccounts.deletedAt })
          .from(customerAccounts)
          .where(eq(customerAccounts.id, customer.accountId))
      );
      expect(account?.deletedAt).not.toBeNull();
      expect(postHogRequests).toEqual([]);
      await sendResponses();
      expect(postHogRequests).toEqual([keepingEvents(customer)]);
    });

    test("is deleted, with its events kept, after the app refuses analytics", async () => {
      const customer = await signIn("app-withdrawal");
      const answer = await chooseAnalytics(customer, false);

      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body)).toMatchObject({ granted: false });
      await sendResponses();
      expect(postHogRequests).toEqual([keepingEvents(customer)]);
    });

    test("is left alone by a grant and by a deletion Better Auth refuses", async () => {
      const customer = await signIn("app-kept");
      expect((await chooseAnalytics(customer, true)).status).toBe(200);
      await Effect.runPromise(
        database()
          .db.update(authSession)
          .set({ createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000) })
          .where(eq(authSession.userId, customer.accountId))
      );
      expect((await deleteAccount(customer)).body).toBe(
        '{"status":"reauthentication-required"}'
      );

      await sendResponses();
      expect(reported.get(customer.cookie)).toBeUndefined();
      expect(postHogRequests).toEqual([]);
      expect(logLines("anonymisation")).toEqual([]);
    });

    test("is reported only by its own request when requests overlap", async () => {
      const sign = (label: string) =>
        Promise.all(
          Array.from({ length: 3 }, (_, index) => signIn(`${label}-${index}`))
        );
      const deleting = await sign("overlap-delete");
      const withdrawing = await sign("overlap-withdraw");
      const granting = await sign("overlap-grant");
      // Every deletion waits for the others and for the preference saves, so
      // all of them are being served when the first one reports.
      const meeting = makeMeetingPoint(deleting.length + 1);
      whileDeleting = meeting.arrive("deleting");

      const deletions = deleting.map(deleteAccount);
      const saves = await Promise.all([
        ...withdrawing.map((customer) => chooseAnalytics(customer, false)),
        ...granting.map((customer) => chooseAnalytics(customer, true)),
      ]);
      await Effect.runPromise(meeting.arrive("deleting"));
      const answers = [...(await Promise.all(deletions)), ...saves];

      expect(meeting.arrivals()).toEqual({ deleting: deleting.length + 1 });
      expect(answers.map(({ status }) => status)).toEqual(
        answers.map(() => 200)
      );
      for (const { cookie, accountId } of deleting)
        expect(reported.get(cookie)).toEqual({
          reason: "deleted-account",
          accountId,
        });
      for (const { cookie, accountId } of withdrawing)
        expect(reported.get(cookie)).toEqual({
          reason: "withdrawn-account",
          accountId,
        });
      for (const { cookie } of granting)
        expect(reported.get(cookie)).toBeUndefined();

      await sendResponses();
      expect(postHogRequests).toHaveLength(6);
      expect(postHogRequests).toEqual(
        expect.arrayContaining([...deleting, ...withdrawing].map(keepingEvents))
      );
    });

    test.each([
      ["deletion", deleteAccount, "account.deletion"],
      [
        "withdrawal",
        (customer: Customer) => chooseAnalytics(customer, false),
        "account.analytics-withdrawal",
      ],
    ] as const)(
      "stays recorded for the backend, and unnamed in logs, when the reply to a %s is lost",
      async (label, act, operation) => {
        const customer = await signIn(`lost-${label}`);
        consoleLines.length = 0;
        replyLost = true;

        expect((await act(customer)).status).toBe(503);

        await sendResponses();
        expect(postHogRequests).toEqual([]);
        expect(logLines(`${operation}.anonymisation-requested`)).toHaveLength(
          1
        );
        expect(consoleLines.join("\n")).not.toContain(customer.accountId);
        const requests = await Effect.runPromise(
          database()
            .db.select({
              accountId: analyticsPersonAnonymisations.accountId,
              attemptCount: analyticsPersonAnonymisations.attemptCount,
            })
            .from(analyticsPersonAnonymisations)
            .where(
              eq(analyticsPersonAnonymisations.accountId, customer.accountId)
            )
        );
        expect(requests).toEqual([
          { accountId: customer.accountId, attemptCount: 0 },
        ]);
      }
    );

    test("is reported by a deletion through Better Auth's own endpoint", async () => {
      const { accountId, cookie } = await signIn("better-auth-deletion");
      const response = await Effect.runPromise(
        forwardToContainer({
          surface: "better-auth",
          method: "POST",
          pathAndQuery: "/api/auth/delete-user",
          headers: [
            ["cookie", cookie],
            ["origin", origin],
            ["content-type", "application/json"],
          ],
          body: new TextEncoder().encode("{}"),
        })
      );

      expect(response.status).toBe(200);
      expect(response.personAnonymisation).toEqual({
        reason: "deleted-account",
        accountId,
      });
    });

    test("is reported by the website's own deletion RPC, which logs no miss", async () => {
      const customer = await signIn("web-deletion");
      consoleLines.length = 0;
      const { result } = await container().runPromise(
        RpcTest.makeClient(AccountRpcs).pipe(
          Effect.flatMap((client) => client["Account.deleteAccount"]()),
          Effect.scoped,
          Effect.provide(caller(customer.cookie))
        )
      );

      expect(result.personAnonymisation).toEqual({
        reason: "deleted-account",
        accountId: customer.accountId,
      });
      expect(logLines("anonymisation-requested")).toHaveLength(1);
      expect(logLines("anonymisation-unreported")).toEqual([]);
    });
  }
);
