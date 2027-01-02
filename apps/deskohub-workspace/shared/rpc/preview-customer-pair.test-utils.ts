import { expect, mock } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import type * as BookingBackend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import type { makeRecordingCloudinary } from "@deskohub/workspace-backend/shared/preview-media.test-utils";
import {
  previewEnvironmentSecretId,
  previewFrontendGrantProps,
  type previewQueueGrantProps,
  previewSandboxProjectNumber,
  previewServiceGrantProps,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { decodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { previewDatabaseEndpoint } from "@deskohub/workspace-cloud-run/preview-generation";
import {
  type PreviewProofTarget,
  previewProofIdentity,
} from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  type PostHogFeatureFlagKey,
  postHogFeatureFlags,
} from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { ConfigProvider, Effect, Predicate, Redacted } from "effect";
import { syntheticDotyposCustomerId } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  assertLoopbackPostgresUrl,
  deploymentOriginOf,
  openLoopbackSuiteDatabase,
  seedMarketingConsent,
  signedInPreviewCustomer,
} from "./preview-booking-host.test-utils";
import { makeGoogleSigner } from "./preview-cache-receiver.test-utils";
import { createPreviewMcpAgentRegistry } from "./preview-connected-reservations.test-utils";
import { installedPair } from "./preview-frontend-application.test-utils";
import { previewFrontendBootstrap } from "./preview-frontend-bootstrap";
import { bootWorld } from "./preview-frontend-bootstrap.test-utils";
import type { PreviewFrontendSession } from "./preview-frontend-session";
import type { PreviewAccessPolicies } from "./preview-frontend-session.test-utils";
import {
  afterPreviewResponse,
  expectApplicationCall,
  loadPreviewRoutes,
} from "./preview-routes.test-utils";

// Each operation in this journey invokes one application RPC. Check the
// observation order even for typed refusals and reads after a write.
const checkApplicationCalls = (
  session: PreviewFrontendSession,
  stages: readonly string[]
): PreviewFrontendSession => {
  // Bootstrap reads the record. The API identity is requested lazily.
  expect(stages).toEqual(["subject", "exchange"]);
  return {
    ...session,
    withClient: (caller, use, deadline) =>
      Effect.suspend(() => {
        const before = stages.length;
        return session.withClient(caller, use, deadline).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              expectApplicationCall(stages, before);
            })
          )
        );
      }),
  };
};

/** What a journey did to the pair beyond serving its customers. */
interface InstallationActivity {
  /** The installed record each frontend start read, in order. */
  readonly records: readonly string[];
  readonly writes: number;
}

type ReleaseChoices = Readonly<Partial<Record<PostHogFeatureFlagKey, boolean>>>;

type PolicyGrant =
  | ReturnType<typeof previewFrontendGrantProps>
  | ReturnType<typeof previewServiceGrantProps>
  | ReturnType<typeof previewQueueGrantProps>;

interface SandboxPolicy {
  readonly bindings?: readonly {
    readonly role: string;
    readonly members?: readonly string[];
    readonly condition?: unknown;
  }[];
}

/**
 * Decide access from the policies the simulated provider holds right now.
 * Only the shutdown controllers' accepted writes can change an answer.
 */
const previewPolicies = (
  sandbox: Awaited<ReturnType<typeof installedPair>>["mock"]
) => {
  const policyOf = ({ kind, name }: PolicyGrant): SandboxPolicy | undefined => {
    const { invokerPolicies, queuePolicies } = sandbox.sandbox.queues;
    if (kind === "run.service") return sandbox.running.get(name)?.policy;
    if (kind === "cloudtasks.queue") return queuePolicies.get(name);
    return invokerPolicies.get(name.split("/serviceAccounts/")[1]);
  };
  const holds = (grant: PolicyGrant) =>
    (policyOf(grant)?.bindings ?? []).some(
      ({ role, members, condition }) =>
        role === grant.role &&
        condition === undefined &&
        (members ?? []).includes(grant.member)
    );
  const accessOf = (target: PreviewProofTarget): PreviewAccessPolicies => {
    const identity = previewProofIdentity(target);
    if (!identity) throw new Error("Missing preview identity");
    const { resources } = identity.desired;
    const mint = previewFrontendGrantProps(resources, target.deploymentId);
    const invoke = previewServiceGrantProps(resources, "api");
    return {
      mayMint: (account) =>
        mint.name.endsWith(`/serviceAccounts/${account}`) && holds(mint),
      mayInvoke: (account) =>
        holds({ ...invoke, member: `serviceAccount:${account}` }),
    };
  };
  return { holds, policyOf, accessOf };
};

export interface BookingQueues {
  readonly holds: (grant: PolicyGrant) => boolean;
  readonly tasks: Map<string, { tasks: { readonly httpRequest: unknown }[] }>;
  readonly replays: {
    readonly queue: string;
    readonly publisher: "api" | "worker";
    readonly send: () => Promise<Response>;
  }[];
}

const prepareCustomers = async (
  lifetime: AsyncDisposableStack,
  backend: typeof BookingBackend,
  releases: {
    readonly website?: ReleaseChoices;
    readonly first?: ReleaseChoices;
    readonly second?: ReleaseChoices;
  },
  closing = false
) => {
  const {
    expectForeignProvidersRefused,
    originalNormalizePostgresConnectionUrl,
    previewProviders,
    readUserLocalePreference,
    seedPreviewDotyposFixture,
    loginPreviewCustomer,
  } = backend;
  const configuredDatabaseUrl = process.env.WORKSPACE_TEST_DATABASE_URL;
  if (!configuredDatabaseUrl) throw new Error("Missing test database");
  assertLoopbackPostgresUrl(
    configuredDatabaseUrl,
    "WORKSPACE_TEST_DATABASE_URL"
  );

  const cimdNode = { ...(await import("@better-auth/cimd/node")) };
  const firewall = { ...(await import("@vercel/firewall")) };
  const nextServer = { ...(await import("next/server")) };
  const mcpAgents = createPreviewMcpAgentRegistry();
  let toolCalls = 0;
  const checkRateLimit = async () => {
    toolCalls++;
    return { rateLimited: false };
  };
  const firstSuite = await openLoopbackSuiteDatabase("preview_app_first");
  lifetime.defer(() => firstSuite.database.close());
  const secondSuite = await openLoopbackSuiteDatabase("preview_app_second");
  lifetime.defer(() => secondSuite.database.close());
  expect(firstSuite.url === secondSuite.url).toBe(false);

  const pair = await installedPair();
  const {
    mock: sandbox,
    before,
    first,
    second,
    firstVersion,
    secondVersion,
    records,
    versions,
    bindings,
  } = pair;

  const firstBinding = decodePreviewEnvironmentBinding(bindings[0]);
  const secondBinding = decodePreviewEnvironmentBinding(bindings[1]);
  if (!firstBinding || !secondBinding) {
    throw new Error("Expected valid installed preview bindings.");
  }

  // Only the exact installed API connections lead to loopback databases.
  // The independent frontend connection can use a different credential
  // for the same writer and must never be used by the API or worker.
  const { installedDatabaseValue } = await import(
    new URL(
      "../../../../.github/actions/workspace-backend-preview/initial-database.test-utils.mjs",
      import.meta.url
    ).href
  );
  const installedWriter = (target: PreviewProofTarget) => {
    const identity = previewProofIdentity(target);
    if (!identity) throw new Error("Missing preview database identity");
    const { environment_id, resources } = identity.desired;
    const name = previewEnvironmentSecretId(environment_id, "database");
    const container = sandbox.sandbox.secrets.get(
      `projects/${previewSandboxProjectNumber}/secrets/${name}`
    );
    const url = installedDatabaseValue(
      container,
      resources.service_accounts.api
    );
    if (
      !Predicate.isString(url) ||
      previewDatabaseEndpoint(url) !== target.databaseEndpoint
    )
      throw new Error("Missing installed preview database");
    return url;
  };
  const firstSyntheticUrl = installedWriter(firstBinding.expected);
  const secondSyntheticUrl = installedWriter(secondBinding.expected);
  if (firstSyntheticUrl === secondSyntheticUrl) {
    throw new Error("Expected distinct synthetic preview writers.");
  }

  const mappedConnections = new Map<string, string>([
    [firstSyntheticUrl, firstSuite.url],
    [secondSyntheticUrl, secondSuite.url],
  ]);
  const routedUrls = new Set<string>();
  let refusedConnections = 0;

  mock.module("@deskohub/workspace-backend/db/postgres-connection-url", () => ({
    normalizePostgresConnectionUrl: (connectionString: string) => {
      const target = mappedConnections.get(connectionString);
      if (!target) {
        refusedConnections += 1;
        throw new Error(
          "Refusing unmapped PostgreSQL URL outside the verified preview pair."
        );
      }
      routedUrls.add(connectionString);
      return target;
    },
  }));
  lifetime.defer(() => {
    mock.module(
      "@deskohub/workspace-backend/db/postgres-connection-url",
      () => ({
        normalizePostgresConnectionUrl: originalNormalizePostgresConnectionUrl,
      })
    );
  });
  const run = crypto.randomUUID().slice(0, 8);
  const firstBookingCustomerId = syntheticDotyposCustomerId(
    `preview-booking-first-${run}`
  );
  const firstBookingLocalPart = `delivered+${run}-booking-first`;
  const firstBookingContact = {
    firstName: "Synthetic",
    lastName: "Coworker",
    name: "Synthetic Coworker",
    email: testEmailAddress(firstBookingLocalPart),
    phone: "+420602123456",
  };
  const firstDotypos = seedPreviewDotyposFixture({
    cloudId: `preview-cloud-1-${run}`,
    tableId: `preview-open-1-${run}`,
    customer: {
      id: firstBookingCustomerId,
      firstName: firstBookingContact.firstName,
      lastName: firstBookingContact.lastName,
      email: firstBookingContact.email,
      phone: firstBookingContact.phone,
    },
  });
  // Simulated payments accept only this form of synthetic address.
  const secondCustomerLocalPart = `delivered+${run}-booking-second`;
  const secondDotypos = seedPreviewDotyposFixture({
    cloudId: `preview-cloud-2-${run}`,
    tableId: `preview-open-2-${run}`,
    customer: {
      id: firstBookingCustomerId,
      firstName: "Synthetic",
      lastName: "Sibling",
      email: testEmailAddress(secondCustomerLocalPart),
      phone: "+420602123457",
    },
  });

  const firstProviders = previewProviders(
    firstBinding.expected,
    firstDotypos,
    run
  );
  const secondProviders = previewProviders(
    secondBinding.expected,
    secondDotypos,
    run
  );
  await expectForeignProvidersRefused(firstProviders, secondBinding.expected);
  await expectForeignProvidersRefused(secondProviders, firstBinding.expected);

  lifetime.defer(() => {
    mock.module("@better-auth/cimd/node", () => cimdNode);
    mock.module("@vercel/firewall", () => firewall);
    mock.module("next/server", () => nextServer);
  });
  mock.module("@better-auth/cimd/node", () => ({
    ...cimdNode,
    fetchClientMetadataResource: mcpAgents.fetchClientMetadataResource,
  }));
  mock.module("@vercel/firewall", () => ({
    ...firewall,
    checkRateLimit,
  }));
  // The test website is installed separately from its API. Its own
  // release choices are fixed before loading the website route modules.
  if (releases.website) {
    const websiteConfig = {
      ...(await import("@/shared/backend/config/posthog.config")),
    };
    const featureFlagOverrides = backend.resolveFeatureFlagOverrides(
      Object.fromEntries(
        postHogFeatureFlags.keys.map((key) => [
          key,
          releases.website?.[key] ?? false,
        ])
      )
    );
    lifetime.defer(() => {
      mock.module(
        "@/shared/backend/config/posthog.config",
        () => websiteConfig
      );
    });
    mock.module("@/shared/backend/config/posthog.config", () => ({
      ...websiteConfig,
      postHogRuntimeConfig: {
        ...websiteConfig.postHogRuntimeConfig,
        featureFlagOverrides,
      },
    }));
  }
  const cache = { ...(await import("next/cache")) };
  const { recordNextCache } = await import(
    "@/shared/testing/next-cache-recorder.test-utils"
  );
  const { module: nextCache, calls: cacheCalls } = recordNextCache();
  lifetime.defer(() => {
    mock.module("next/cache", () => cache);
  });
  type InvalidationProfile = Parameters<typeof nextCache.revalidateTag>[1];
  const revalidatedPaths: Parameters<typeof nextCache.revalidatePath>[] = [];
  const websiteInvalidations: Array<{
    readonly tag: string;
    readonly profile?: InvalidationProfile;
  }> = [];
  mock.module("next/cache", () => ({
    ...nextCache,
    revalidatePath: (...args: Parameters<typeof nextCache.revalidatePath>) => {
      revalidatedPaths.push(args);
    },
    updateTag: (tag: string) => {
      websiteInvalidations.push({ tag });
    },
    revalidateTag: (tag: string, profile: InvalidationProfile) => {
      websiteInvalidations.push({ tag, profile });
    },
  }));
  mock.module("next/server", () => ({
    ...nextServer,
    connection: async () => {},
    after: afterPreviewResponse,
  }));
  const frontend = await loadPreviewRoutes();
  const { publishedApplication } = await import(
    new URL(
      "../../../deskohub-workspace-api/src/preview-application.test-utils.mjs",
      import.meta.url
    ).href
  );

  const profile = (index: 0 | 1, overrides?: ReleaseChoices) =>
    overrides
      ? {
          featureFlags: {
            binding: new TextDecoder().decode(bindings[index]),
            overrides,
          },
        }
      : {};
  const livePolicies = previewPolicies(sandbox);
  const queues: BookingQueues = {
    holds: livePolicies.holds,
    tasks: sandbox.sandbox.queues.tasks,
    replays: [],
  };
  const one = await publishedApplication(sandbox, first.options, firstVersion, {
    publishTasks: true,
    queues: closing ? queues : undefined,
    external: { ...firstProviders, checkoutPayment: "mock" },
    ...profile(0, releases.first),
  });
  lifetime.defer(() => one.dispose());
  const two = await publishedApplication(
    sandbox,
    second.options,
    secondVersion,
    {
      publishTasks: true,
      queues: closing ? queues : undefined,
      external: { ...secondProviders, checkoutPayment: "mock" },
      ...profile(1, releases.second),
    }
  );
  lifetime.defer(() => two.dispose());

  expect(one.expected.commitSha).toBe(two.expected.commitSha);
  expect(one.expected.prNumber).not.toBe(two.expected.prNumber);
  expect(one.expected.deploymentId).not.toBe(two.expected.deploymentId);
  expect(one.listener).not.toBe(two.listener);
  expect(new URL(one.listener).hostname).toBe("127.0.0.1");
  expect(new URL(two.listener).hostname).toBe("127.0.0.1");
  expect(one.frontend.binding).toEqual(bindings[0]);
  expect(two.frontend.binding).toEqual(bindings[1]);
  expect(
    Redacted.value(one.frontend.databaseUrl) ===
      Redacted.value(first.options.pooled)
  ).toBe(true);
  expect(Redacted.value(one.frontend.databaseUrl) === firstSyntheticUrl).toBe(
    false
  );
  expect(
    Redacted.value(two.frontend.databaseUrl) ===
      Redacted.value(second.options.pooled)
  ).toBe(true);
  expect(Redacted.value(two.frontend.databaseUrl) === secondSyntheticUrl).toBe(
    false
  );

  const sharedCustomerId = syntheticDotyposCustomerId(
    `preview-app-customer-${run}`
  );
  const bystanderCustomerId = syntheticDotyposCustomerId(
    `preview-app-bystander-${run}`
  );

  const firstSendId = await seedMarketingConsent(
    firstSuite.database,
    sharedCustomerId
  );
  await seedMarketingConsent(firstSuite.database, bystanderCustomerId);
  const secondSendId = await seedMarketingConsent(
    secondSuite.database,
    sharedCustomerId
  );

  const firstCustomer = await signedInPreviewCustomer(loginPreviewCustomer, {
    sandbox,
    options: first.options,
    version: firstVersion,
    database: firstSuite.database,
    localPart: firstBookingLocalPart,
    linkedCustomer: firstBookingCustomerId,
  });
  const firstBystander = await signedInPreviewCustomer(loginPreviewCustomer, {
    sandbox,
    options: first.options,
    version: firstVersion,
    database: firstSuite.database,
    localPart: `preview-app-locale-first-bystander-${run}`,
  });
  const secondCustomer = await signedInPreviewCustomer(loginPreviewCustomer, {
    sandbox,
    options: second.options,
    version: secondVersion,
    database: secondSuite.database,
    localPart: secondCustomerLocalPart,
    linkedCustomer: firstBookingCustomerId,
  });
  const secondBystander = await signedInPreviewCustomer(loginPreviewCustomer, {
    sandbox,
    options: second.options,
    version: secondVersion,
    database: secondSuite.database,
    localPart: `preview-app-locale-second-bystander-${run}`,
  });
  expect(
    new Set([
      firstCustomer.accountId,
      firstBystander.accountId,
      secondCustomer.accountId,
      secondBystander.accountId,
    ]).size
  ).toBe(4);
  for (const [database, accountId] of [
    [firstSuite.database, firstCustomer.accountId],
    [firstSuite.database, firstBystander.accountId],
    [secondSuite.database, secondCustomer.accountId],
    [secondSuite.database, secondBystander.accountId],
  ] as const) {
    expect(await readUserLocalePreference(database, accountId)).toBeNull();
  }

  const signer = await makeGoogleSigner();
  const withFrontend = async <A, E>(
    application: typeof one,
    exerciseFrontend: (context: {
      readonly session: PreviewFrontendSession;
      readonly active: PreviewFrontendSession;
      readonly routes: ReturnType<typeof frontend>;
      readonly world: ReturnType<typeof bootWorld>;
      readonly origin: string;
    }) => Effect.Effect<A, E>
  ) => {
    const ownOrigin = deploymentOriginOf(application);
    const world = bootWorld(
      application.expected,
      records,
      application.expected.deploymentId,
      application.frontend
    );
    world.enforce(livePolicies.accessOf(application.expected));
    try {
      world.provider.answer = (request) => application.handler(request);
      const booking = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const active = yield* previewFrontendBootstrap(world.input, {
              ...world.dependencies,
              googleIdentityKeys: signer.keys,
            }).pipe(
              Effect.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromEnvRecord({
                    VERCEL_ENV: "preview",
                    WORKSPACE_PAYMENT_PROVIDER: "mock",
                    VERCEL_AUTOMATION_BYPASS_SECRET: crypto.randomUUID(),
                  })
                )
              )
            );
            const session = checkApplicationCalls(active, world.stages);
            const routes = frontend(active, ownOrigin, world.stages);
            return yield* exerciseFrontend({
              session,
              active,
              routes,
              world,
              origin: ownOrigin,
            });
          })
        )
      );
      return booking;
    } finally {
      await world.dispose();
    }
  };

  return {
    pair,
    livePolicies,
    queues,
    run,
    firstSuite,
    secondSuite,
    firstBinding,
    secondBinding,
    one,
    two,
    firstCustomer,
    secondCustomer,
    firstBystander,
    secondBystander,
    firstProviders,
    secondProviders,
    firstDotypos,
    secondDotypos,
    sharedCustomerId,
    bystanderCustomerId,
    firstSendId,
    secondSendId,
    firstBookingContact,
    firstBookingCustomerId,
    signer,
    mcpAgents,
    withFrontend,
    websiteInvalidations,
    revalidatedPaths,
    cacheCalls,
    countToolCalls: () => toolCalls,
    // By default each frontend starts once and nothing changes a provider.
    checkIsolation: (
      observed: InstallationActivity = { records: versions, writes: 0 }
    ) => {
      expect(records.reads).toEqual([...observed.records]);
      expect(sandbox.writes).toHaveLength(before + observed.writes);
      expect(refusedConnections).toBe(0);
      expect(routedUrls.size).toBe(2);
    },
  };
};

export type InstalledCustomers = Awaited<ReturnType<typeof prepareCustomers>>;

export const withInstalledCustomers = async (
  backend: typeof BookingBackend,
  exercise: (pair: InstalledCustomers) => Promise<void>,
  releases: Parameters<typeof prepareCustomers>[2] = {}
) => {
  await using lifetime = new AsyncDisposableStack();
  const prepared = await prepareCustomers(lifetime, backend, releases);
  await exercise(prepared);
  prepared.checkIsolation();
};

/**
 * The same installed pair for a journey that closes one of them. It accounts
 * for its own frontend starts and policy changes.
 */
export const withClosingCustomers = async (
  backend: typeof BookingBackend,
  exercise: (pair: InstalledCustomers) => Promise<InstallationActivity>
) => {
  await using lifetime = new AsyncDisposableStack();
  const prepared = await prepareCustomers(lifetime, backend, {}, true);
  prepared.checkIsolation(await exercise(prepared));
};

export const installedMedia = (
  backend: typeof BookingBackend,
  createMedia: () => ReturnType<typeof makeRecordingCloudinary>
) => {
  const hosts = new Map<string, ReturnType<typeof makeRecordingCloudinary>>();
  const mediaFor = (deploymentId: string) => {
    const media = hosts.get(deploymentId);
    if (!media) throw new Error("Missing synthetic media installation");
    return media;
  };
  const application = {
    ...backend,
    previewProviders: (
      ...args: Parameters<typeof backend.previewProviders>
    ) => {
      const [expected] = args;
      const media = createMedia();
      hosts.set(expected.deploymentId, media);
      const cloudinary = media.layer;
      return { ...backend.previewProviders(...args), cloudinary };
    },
  };
  return { application, mediaFor };
};
