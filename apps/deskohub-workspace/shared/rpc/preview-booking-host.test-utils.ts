import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import type { loginPreviewCustomer } from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { previewFrontendOrigin } from "@deskohub/workspace-cloud-run/preview-generation";
import type {
  AnonymousCaller,
  makeWorkspaceRpcClient,
} from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { customerMarketingConsents } from "@/db/schema";
import { seedCampaignSend } from "@/features/email-campaigns/backend/email-campaigns.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  connectPassCustomerMcp,
  type PassConnectionOptions,
} from "./preview-connected-passes.test-utils";
import {
  connectReadOnlyCustomerMcp,
  type PreviewOAuthDiscovery,
  type SyntheticPreviewOAuthAgent,
} from "./preview-connected-reservations.test-utils";
import {
  appAccount,
  type installedPair,
} from "./preview-frontend-application.test-utils";
import type { PreviewFrontendSession } from "./preview-frontend-session";
import { previewCaller } from "./preview-frontend-startup.test-utils";
import { previewMcpUrl } from "./preview-mcp-client.test-utils";
import type {
  loadPreviewRoutes,
  PreviewAppRoutes,
  PreviewRoutes,
} from "./preview-routes.test-utils";

const loopbackHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export const assertLoopbackPostgresUrl = (
  rawUrl: string,
  label: string
): string => {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`${label} must use a PostgreSQL URL.`);
  }
  if (
    !loopbackHosts.has(parsed.hostname) ||
    [...parsed.searchParams.keys()].some((key) =>
      ["host", "hostaddr", "port", "service", "connectionstring"].includes(
        key.toLowerCase()
      )
    )
  ) {
    throw new Error(`${label} must target a loopback PostgreSQL host.`);
  }
  return rawUrl;
};

export interface LoopbackSuiteDatabase {
  readonly database: WorkspacePostgresSuiteDatabase;
  readonly url: string;
}

export const openLoopbackSuiteDatabase = async (
  namePrefix: string
): Promise<LoopbackSuiteDatabase> => {
  const database = await createWorkspacePostgresSuiteDatabase(namePrefix);
  if (!database) {
    throw new Error("Expected a disposable suite database.");
  }
  try {
    const { connectionString } = database.pool.options;
    if (!connectionString) {
      throw new Error("Suite database pool has no connection string.");
    }
    return {
      database,
      url: assertLoopbackPostgresUrl(connectionString, namePrefix),
    };
  } catch (cause) {
    await database.close();
    throw cause;
  }
};

export const seedMarketingConsent = async (
  database: WorkspacePostgresSuiteDatabase,
  dotyposCustomerId: DotyposCustomerId
) => {
  const { sendId } = await seedCampaignSend(database.db, {
    purpose: "marketing",
    recipients: [{ dotyposCustomerId, status: "delivered" }],
  });
  await Effect.runPromise(
    database.db.insert(customerMarketingConsents).values({
      dotyposCustomerId,
      documentHash: "synthetic-preview-hash",
      locale: "cs-CZ",
      grantedAt: Temporal.Instant.from("2026-01-01T00:00:00Z"),
    })
  );
  return sendId;
};

export type InstalledPair = Awaited<ReturnType<typeof installedPair>>;

export const deploymentOriginOf = (application: {
  readonly frontend: { readonly env: { readonly VERCEL_URL: string } };
}) => {
  const origin = previewFrontendOrigin(application.frontend.env.VERCEL_URL);
  if (!origin) {
    throw new Error("Expected synthetic preview deployment origin.");
  }
  return origin;
};

export function preferences(
  session: PreviewFrontendSession,
  caller: AnonymousCaller = previewCaller
) {
  return {
    read: () =>
      session.withClient(caller, (client) =>
        client.accountSavedLocalePreference()
      ),
    save: (locale: SupportedLocale) =>
      session.withClient(caller, (client) =>
        client.updateAccountLocalePreference({ locale })
      ),
  };
}

// Use independent Better Auth test instances on the disposable PR databases.
// Keep each synthetic session inside its own customer helpers.
export async function signedInPreviewCustomer(
  login: typeof loginPreviewCustomer,
  input: {
    readonly sandbox: InstalledPair["mock"];
    readonly options: InstalledPair["first"]["options"];
    readonly version: InstalledPair["firstVersion"];
    readonly database: WorkspacePostgresSuiteDatabase;
    readonly localPart: string;
    readonly linkedCustomer?: DotyposCustomerId;
  }
) {
  const { publishedRuntime } = await import(
    new URL(
      "../../../deskohub-workspace-api/src/preview-task-worker.test-utils.mjs",
      import.meta.url
    ).href
  );
  const { previewAccountConfig } = await import(
    new URL(
      "../../../deskohub-workspace-api/src/preview-application.test-utils.mjs",
      import.meta.url
    ).href
  );
  const { origin, runtime, resources } = await publishedRuntime(
    input.sandbox,
    input.options,
    input.version
  );
  const api = previewAccountConfig(runtime("api"), resources);
  const { accountId, cookie } = await login({
    origin,
    secrets: api.BETTER_AUTH_SECRETS,
    database: input.database,
    localPart: input.localPart,
    linkedCustomer: input.linkedCustomer,
  });
  return {
    accountId,
    preferences: (session: PreviewFrontendSession) =>
      preferences(session, { ...previewCaller, cookie }),
    web: (routes: ReturnType<Awaited<ReturnType<typeof loadPreviewRoutes>>>) =>
      routes.web(cookie),
    app: (routes: PreviewAppRoutes, currentOrigin: string) =>
      appAccount(routes, currentOrigin, cookie),
    browserMcp: (send: PreviewRoutes["mcp"]) => (request: Request) => {
      if (request.url !== previewMcpUrl(origin).href) {
        throw new Error("Cannot send a customer session to another preview.");
      }
      const headers = new Headers(request.headers);
      headers.set("origin", origin);
      headers.set("cookie", cookie);
      return send(new Request(request, { headers }));
    },
    sameOriginAuth: (send: PreviewRoutes["auth"]) => (request: Request) => {
      if (new URL(request.url).origin !== origin) {
        throw new Error("Cannot send a customer session to another preview.");
      }
      const headers = new Headers(request.headers);
      headers.set("origin", origin);
      headers.set("cookie", cookie);
      return send(new Request(request, { headers }));
    },
    foreignAuth:
      (send: PreviewRoutes["auth"], targetOrigin: string) =>
      (request: Request) => {
        if (targetOrigin === origin) {
          throw new Error("Expected a foreign preview origin.");
        }
        if (new URL(request.url).origin !== targetOrigin) {
          throw new Error("Unexpected foreign preview auth request origin.");
        }
        const headers = new Headers(request.headers);
        headers.set("origin", targetOrigin);
        headers.set("cookie", cookie);
        return send(new Request(request, { headers }));
      },
    connectReadOnlyMcp: (
      origin: string,
      routes: Pick<PreviewRoutes, "auth" | "mcp">,
      discovery: PreviewOAuthDiscovery,
      agent: SyntheticPreviewOAuthAgent
    ) =>
      connectReadOnlyCustomerMcp({
        origin,
        discovery,
        routes,
        cookie,
        agent,
      }),
    connectPassMcp: (
      origin: string,
      routes: Pick<PreviewRoutes, "auth" | "mcp">,
      discovery: PreviewOAuthDiscovery,
      agent: SyntheticPreviewOAuthAgent,
      options?: PassConnectionOptions
    ) =>
      connectPassCustomerMcp({
        origin,
        discovery,
        routes,
        cookie,
        agent,
        ...options,
      }),
    withClient: <A, E>(
      session: PreviewFrontendSession,
      locale: SupportedLocale,
      use: (
        client: Effect.Success<ReturnType<typeof makeWorkspaceRpcClient>>
      ) => Effect.Effect<A, E>
    ) => session.withClient({ ...previewCaller, locale, cookie }, use),
  };
}

export type SignedInPreviewCustomer = Awaited<
  ReturnType<typeof signedInPreviewCustomer>
>;
