import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  type CustomerAccountSession,
  CustomerAuthentication,
} from "@deskohub/workspace-backend/features/account/backend/customer-authentication.service";
import { accountTargetFingerprint } from "@deskohub/workspace-backend/features/feature-flags/backend/feature-flag-classification";
import { CurrentFeatureFlagAccount } from "@deskohub/workspace-backend/shared/backend/workspace-request-context";
import { getPostHogAccountDistinctId } from "@deskohub/workspace-domain/features/account/posthog-account-distinct-id";
import { savedConsentCookie } from "@deskohub/workspace-domain/shared/utils/consent-cookie.test-utils";
import { Effect, Layer } from "effect";
import { testCustomerSession } from "@/features/account/backend/account-operations.test-utils";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import {
  withAnonymousVisitor,
  withWorkspaceRequestContext,
} from "@/shared/backend/workspace-request-context";
import {
  POSTHOG_DISTINCT_ID_COOKIE,
  POSTHOG_SESSION_ID_COOKIE,
} from "@/shared/utils/posthog-session-cookies";
import { getCurrentFeatureFlagAudience } from "./subject";

let session: CustomerAccountSession | null;
let sessionReads: number;
let preference: "grant" | "withdraw" | "unavailable";
let ledgerReads: number;

mock.module(
  "@/features/account/backend/customer-authentication.service",
  () => ({
    CustomerAuthentication: class extends CustomerAuthentication {
      static Default = Layer.succeed(CustomerAuthentication, {
        currentUser: Effect.sync(() => {
          sessionReads++;
          return session;
        }),
      });
    },
  })
);
mock.module("@/features/legal/backend/legal-transport.server", () => ({
  readAccountAnalyticsPreference: () =>
    Effect.suspend(() => {
      ledgerReads++;
      return preference === "unavailable"
        ? Effect.fail(new Error("ledger unavailable"))
        : Effect.succeed({
            status: "available",
            granted: preference === "grant",
          });
    }),
}));

const login = "__Secure-better-auth.session_token=synthetic-session";
const grant = savedConsentCookie({ categories: ["necessary", "analytics"] });
const decline = savedConsentCookie({ categories: ["necessary"] });
const old = savedConsentCookie({
  categories: ["necessary", "analytics"],
  revision: 0,
});
const account = getPostHogAccountDistinctId(testCustomerSession.accountId);
let policy: "allowed" | "disabled";
const remote = mock(() =>
  Effect.die(new Error("Unexpected remote flag request"))
);
mock.module("./node", () => ({ nodeFeatureFlags: { evaluateFlags: remote } }));
mock.module("./remote-evaluation-policy.server", () => ({
  remoteEvaluationPolicy: Effect.sync(() => policy),
}));
mock.module("./feature-flag-evaluation-mode.server", () => ({
  classifyNextWorkspaceFeatureFlags: async () => ({
    classified: true,
    values: {},
    accountTargets: {
      saved_payment_methods: [accountTargetFingerprint(account)],
    },
  }),
  getGlobalWorkspaceFeatureFlagValue: async () => undefined,
  getWorkspaceFeatureFlagConstancy: async () => ({ kind: "per-request" }),
}));
const headersFor = (cookie: string) =>
  new Headers({
    cookie,
    "x-posthog-distinct-id": "workspace-account:unverified-header",
    "x-posthog-session-id": "synthetic-session",
  });
const request = (headers: Headers) =>
  Effect.runPromise(
    getCurrentFeatureFlagAudience().pipe(withWorkspaceRequestContext(headers))
  );
const anonymous = {
  distinctId: "deskohub-workspace:global-release",
  sendFeatureFlagEvents: false,
};

beforeEach(() => {
  session = testCustomerSession;
  preference = "grant";
  policy = "allowed";
  remote.mockClear();
  sessionReads = 0;
  ledgerReads = 0;
});

describe("website account audience", () => {
  test("the page and action gates agree across sessions, withdrawal and preview without remote evaluation", async () => {
    const { SavedPaymentMethodsReleaseGate: gate } = await import(
      "@/features/account/backend/account-release-gates"
    );
    const verify = (choice = grant) =>
      Effect.runPromise(
        Effect.all([gate.decision, gate.isOpen], {
          concurrency: "unbounded",
        }).pipe(
          Effect.provide(gate.Live),
          withWorkspaceRequestContext(headersFor([login, choice].join("; ")))
        )
      );
    policy = "disabled";
    expect(await verify()).toEqual([false, false]);
    policy = "allowed";
    expect(await verify(decline)).toEqual([false, false]);
    expect([sessionReads, ledgerReads]).toEqual([0, 0]);
    expect(await verify()).toEqual([true, true]);
    expect([sessionReads, ledgerReads]).toEqual([1, 1]);
    preference = "withdraw";
    expect(await verify()).toEqual([false, false]);
    preference = "grant";
    session = {
      ...testCustomerSession,
      accountId: customerAccountIdSchema.make("another-customer"),
    };
    expect(await verify()).toEqual([false, false]);
    expect(remote).not.toHaveBeenCalled();
  });

  test("uses the verified account even before the analytics SDK has written any identity cookies", async () => {
    const headers = headersFor([login, grant].join("; "));
    const [one, two] = await Promise.all([request(headers), request(headers)]);
    expect(one.account).toBe(account);
    expect(two.subject).toEqual({
      distinctId: account,
      sendFeatureFlagEvents: true,
    });
    expect([sessionReads, ledgerReads]).toEqual([1, 1]);
    session = {
      ...testCustomerSession,
      accountId: customerAccountIdSchema.make("another-customer"),
    };
    expect((await request(headersFor([login, grant].join("; ")))).account).toBe(
      getPostHogAccountDistinctId(session.accountId)
    );
  });

  test("never accepts a caller's account identifier as authority", async () => {
    const stale = [
      grant,
      `${POSTHOG_DISTINCT_ID_COOKIE}=${account}`,
      `${POSTHOG_SESSION_ID_COOKIE}=synthetic-session`,
    ].join("; ");
    expect((await request(headersFor(stale))).subject).toEqual(anonymous);
    const withLogin = await request(headersFor([login, stale].join("; ")));
    expect(withLogin.account).toBe(account);
    expect(withLogin.subject.distinctId).toBe(account);
    session = null;
    expect(
      (await request(headersFor([login, stale].join("; ")))).subject
    ).toEqual(anonymous);
  });

  test("skips account reads unless every device choice is current and granted", async () => {
    for (const choice of [
      "",
      old,
      decline,
      `${grant}; ${decline}`,
      `${old}; ${grant}`,
    ]) {
      const current = await request(headersFor([login, choice].join("; ")));
      expect(current.subject).toEqual(anonymous);
      expect(current.account).toBeUndefined();
    }
    expect([sessionReads, ledgerReads]).toEqual([0, 0]);
  });

  test("a withdrawal, failed consent read, deletion, or missing session cannot identify anyone", async () => {
    const current = () => request(headersFor([login, grant].join("; ")));
    preference = "withdraw";
    expect((await current()).subject).toEqual(anonymous);
    preference = "unavailable";
    expect((await current()).subject).toEqual(anonymous);
    preference = "grant";
    session = { ...testCustomerSession, deletionRequested: true };
    expect((await current()).subject).toEqual(anonymous);
    session = null;
    expect((await current()).subject).toEqual(anonymous);
    expect(ledgerReads).toBe(2);
  });

  test("work without a visitor and an app without device consent never inherit a website grant", async () => {
    const run = withWorkspaceRequestContext(
      headersFor([login, grant].join("; "))
    );
    for (const effect of [
      withAnonymousVisitor(getCurrentFeatureFlagAudience()),
      getCurrentFeatureFlagAudience().pipe(
        Effect.provideService(
          CurrentFeatureFlagAccount,
          Effect.succeed(undefined)
        )
      ),
    ]) {
      expect((await Effect.runPromise(run(effect))).subject).toEqual(anonymous);
    }
    expect(sessionReads).toBe(0);
  });
});
