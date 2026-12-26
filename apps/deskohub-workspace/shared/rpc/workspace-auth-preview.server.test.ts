import "@/shared/testing/workspace-test-env";

import { expect, test } from "bun:test";
import { previewServiceOrigin } from "@deskohub/workspace-cloud-run/preview-generation";
import { CONSENT_COOKIE_NAME } from "@deskohub/workspace-domain/shared/utils/consent-cookie";
import { POSTHOG_DISTINCT_ID_COOKIE } from "@deskohub/workspace-domain/shared/utils/posthog-session-cookies";
import {
  BackendUnavailable,
  maxCallerVisitorIdLength,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Fiber, Option, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { getConsentBannerRevision } from "@/features/legal/consent-banner-revision";
import {
  authBackend,
  checkoutBackend,
  protectedReservationReadsBackend,
  reservationReadsBackend,
} from "./workspace-backend-preview.server";
import {
  authenticatedWorkspaceBackend,
  RequestCaller,
  withWorkspaceRpcClient,
} from "./workspace-rpc-client.server";

const deploymentHost = "workspace-immutable-preview.vercel.app";

const resolveAuthBackend = (host: string) =>
  Effect.runPromise(
    authBackend.pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            WORKSPACE_API_ORIGIN: previewServiceOrigin("api"),
            VERCEL_ENV: "preview",
            VERCEL_URL: host,
            WORKSPACE_PUBLIC_ORIGIN: "https://canonical-workspace.example.test",
            VERCEL_DEPLOYMENT_ID: "dpl_synthetic",
            VERCEL_GIT_COMMIT_SHA: "a".repeat(40),
            VERCEL_GIT_COMMIT_REF: "feat/auth-preview",
            DATABASE_URL:
              "postgresql://ep-synthetic-pooler.eu.aws.neon.tech/workspace",
          })
        )
      )
    )
  );

test("binds auth preview to Vercel's immutable host despite the generic origin override", async () => {
  const backend = await resolveAuthBackend(deploymentHost);
  expect(backend.transport).toBe("preview-rpc");
  expect(backend.publicOrigin).toBe(`https://${deploymentHost}`);
  expect(backend.preview?.generation).toBeDefined();
});

test("standard preview RPCs can complete after five seconds and time out at 25", async () => {
  const { preview } = await resolveAuthBackend(deploymentHost);
  expect(preview).toBeDefined();
  const caller = RequestCaller.customer(new Headers(), "en-US");
  const config = ConfigProvider.fromEnvRecord({
    WORKSPACE_API_ORIGIN: previewServiceOrigin("api"),
    WORKSPACE_GCP_PROJECT_NUMBER: "123",
    WORKSPACE_WIF_POOL: "test-pool",
    WORKSPACE_WIF_PROVIDER: "test-provider",
    WORKSPACE_FRONTEND_SERVICE_ACCOUNT: [
      "frontend",
      "test-project.iam.gserviceaccount.com",
    ].join("@"),
  });

  await Effect.gen(function* () {
    const rejected = yield* withWorkspaceRpcClient(caller, preview, () =>
      Effect.fail(
        new BackendUnavailable({ reason: "http-status", status: 503 })
      )
    ).pipe(Effect.flip);
    expect(rejected).toMatchObject({
      _tag: "PreviewBackendUnavailable",
      reason: "http-status",
      status: 503,
      causeName: "BackendUnavailable",
    });

    const defect = yield* withWorkspaceRpcClient(caller, preview, () =>
      Effect.die(new TypeError("synthetic private detail"))
    ).pipe(Effect.flip);
    expect(defect).toMatchObject({
      _tag: "PreviewBackendUnavailable",
      reason: "protocol",
      causeName: "TypeError",
    });
    expect(JSON.stringify(defect)).not.toContain("synthetic private detail");

    const slow = yield* Effect.forkChild(
      withWorkspaceRpcClient(caller, preview, () => Effect.sleep("6 seconds"))
    );
    yield* TestClock.adjust("6 seconds");
    yield* Fiber.join(slow);

    const stalled = yield* Effect.forkChild(
      withWorkspaceRpcClient(caller, preview, () => Effect.never).pipe(
        Effect.exit
      )
    );
    yield* TestClock.adjust("24 seconds");
    expect(stalled.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(stalled)).toMatchObject({
      _tag: "Failure",
      cause: {
        reasons: [
          {
            error: {
              _tag: "PreviewBackendUnavailable",
              reason: "timeout",
              timeoutMs: 25_000,
            },
          },
        ],
      },
    });
  }).pipe(
    Effect.provide(ConfigProvider.layer(config)),
    Effect.provide(TestClock.layer()),
    Effect.runPromise
  );
});

test("refuses a branch alias in the immutable preview host setting", async () => {
  await expect(
    resolveAuthBackend("workspace-git-branch.vercel.app")
  ).rejects.toThrow();
});

for (const [key, backend] of [
  ["WORKSPACE_CHECKOUT_TRANSPORT", checkoutBackend],
  ["WORKSPACE_RESERVATION_READS_TRANSPORT", reservationReadsBackend],
  [
    "WORKSPACE_PROTECTED_RESERVATION_READS_TRANSPORT",
    protectedReservationReadsBackend,
  ],
] as const) {
  test.each([
    { setting: undefined, expected: "local" },
    { setting: "local", expected: "local" },
    { setting: "rpc", expected: "rpc" },
  ])(`resolves ${key} for $setting`, async ({ setting, expected }) => {
    const config = ConfigProvider.fromEnvRecord({
      VERCEL_ENV: "production",
      ...(setting && { [key]: setting }),
    });
    const resolved = await Effect.runPromise(
      backend.pipe(Effect.provide(ConfigProvider.layer(config)))
    );
    expect(resolved.transport).toBe(expected);
  });
}

test("public RPC callers carry a locale and a fresh correlation ID without cookies", () => {
  const caller = RequestCaller.public("cs-CZ");
  expect(caller.locale).toBe("cs-CZ");
  expect(caller.correlationId).toMatch(/^[a-f0-9-]{36}$/);
  expect(caller.correlationId).not.toBe(
    RequestCaller.public("cs-CZ").correlationId
  );
  expect(caller).not.toHaveProperty("cookie");
});

test("protected reads forward only session and reservation capability cookies", () => {
  const allowed = [
    "__Secure-better-auth.session_token=synthetic-session",
    `__Host-deskohub-reservation-access-${"a".repeat(43)}=synthetic-access`,
    `__Host-deskohub-reservation-invitation-${"b".repeat(43)}=synthetic-invitation`,
    `__Host-deskohub-unlimited-access-${"c".repeat(43)}=synthetic-unlimited`,
  ];
  const headers = new Headers({
    cookie: [
      ...allowed,
      "better-auth.session_data=synthetic-cache",
      "__Host-workspace-marketing-pending=synthetic-marketing",
      "unrelated=synthetic-private",
    ].join("; "),
    "user-agent": "Deskohub RPC test",
    "signature-agent": '"https://agent.example.test"',
  });

  const caller = RequestCaller.protectedReservation(headers, "en-US");
  expect(caller.cookie).toBe(allowed.join("; "));
  expect(caller.locale).toBe("en-US");
  expect(Option.getOrUndefined(caller.userAgent)).toBe("Deskohub RPC test");
  expect(caller.signatureAgent).toBe('"https://agent.example.test"');
});

const visitorHeaders = (analytics: boolean, distinctId?: string) =>
  new Headers({
    cookie: [
      `${CONSENT_COOKIE_NAME}=${encodeURIComponent(
        JSON.stringify({
          revision: getConsentBannerRevision(),
          categories: analytics ? ["necessary", "analytics"] : ["necessary"],
        })
      )}`,
      ...(distinctId ? [`${POSTHOG_DISTINCT_ID_COOKIE}=${distinctId}`] : []),
    ].join("; "),
  });

test("customer calls name the visitor only when the device consented to analytics", () => {
  const consentOf = (headers: Headers) =>
    RequestCaller.customer(headers, "en-US").analyticsConsent;

  expect(consentOf(visitorHeaders(true, "synthetic-visitor"))).toEqual({
    visitorId: "synthetic-visitor",
  });
  expect(consentOf(visitorHeaders(true))).toEqual({});
  expect(
    consentOf(visitorHeaders(true, "v".repeat(maxCallerVisitorIdLength + 1)))
  ).toEqual({});
  expect(consentOf(visitorHeaders(false, "synthetic-visitor"))).toBeUndefined();
  expect(consentOf(new Headers())).toBeUndefined();
  expect(RequestCaller.public("en-US").analyticsConsent).toBeUndefined();
});

const developmentSecret = crypto.randomUUID();
const resolveDevelopmentApi = (overrides: Record<string, string | undefined>) =>
  authenticatedWorkspaceBackend.pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          NODE_ENV: "development",
          VERCEL_ENV: "development",
          WORKSPACE_API_ORIGIN: "http://127.0.0.1:8080",
          WORKSPACE_LOCAL_API_SECRET: developmentSecret,
          ...overrides,
        })
      )
    ),
    Effect.runPromise
  );

test("local development uses only the loopback API credential", async () => {
  const backend = await resolveDevelopmentApi({});
  expect(backend.audience).toBe("http://127.0.0.1:8080");
  const token = await Effect.runPromise(backend.authorization);
  expect(Redacted.value(token) === developmentSecret).toBe(true);
});

test.each([
  { NODE_ENV: "production" },
  { VERCEL_ENV: "preview" },
  { VERCEL_ENV: "production" },
  { VERCEL_ENV: undefined },
  { VERCEL: "1" },
  { WORKSPACE_DEPLOYMENT_STAGE: "production" },
  { WORKSPACE_DEPLOYMENT_STAGE: "preview" },
  { WORKSPACE_API_ORIGIN: "http://localhost:8080" },
  { WORKSPACE_API_ORIGIN: "http://127.0.0.1:8080.example.test" },
  { WORKSPACE_LOCAL_API_SECRET: undefined },
  { WORKSPACE_LOCAL_API_SECRET: "short" },
])("rejects unsafe development RPC configuration %#", async (settings) => {
  await expect(resolveDevelopmentApi(settings)).rejects.toBeDefined();
});
