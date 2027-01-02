import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { savedConsentCookie } from "@deskohub/workspace-domain/shared/utils/consent-cookie.test-utils";
import {
  BackendUnavailable,
  LegalUnavailable,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer, Option, Result, Schema } from "effect";
import { AnalyticsPersonAnonymisation } from "@/features/account/backend/analytics-person-anonymisation";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { getLegalDocumentVersion } from "@/features/legal/document-version";
import { CurrentWorkspaceRequestHeaders } from "@/shared/backend/workspace-request-context";

const { legalBackend } = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);

test.each([
  { setting: undefined, expected: "local" },
  { setting: "local", expected: "local" },
  { setting: "rpc", expected: "rpc" },
])(
  "selects $expected legal transport for $setting",
  async ({ setting, expected }) => {
    const config = ConfigProvider.fromEnvRecord({
      VERCEL_ENV: "production",
      ...(setting && { WORKSPACE_LEGAL_TRANSPORT: setting }),
    });
    const backend = await Effect.runPromise(
      legalBackend.pipe(Effect.provide(ConfigProvider.layer(config)))
    );
    expect(backend.transport).toBe(expected);
  }
);

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type LegalClient = Pick<
  RpcClient,
  | "marketingPreferences"
  | "saveMarketingPreferences"
  | "confirmMarketingManagement"
  | "clearMarketingManagement"
  | "analyticsPreference"
  | "saveAnalyticsPreference"
  | "recordDeviceAnalyticsConsent"
  | "resolveSilentAnalyticsGrant"
>;

const invalidated = [workspaceCacheTags.reservations];
const decidedAt = "2026-06-10T09:30:00.123Z";
const expiresAt = "2026-06-11T09:30:00.000Z";
let failure: BackendUnavailable | LegalUnavailable | undefined;
const respond = <A>(value: A) =>
  failure === undefined ? Effect.succeed(value) : Effect.fail(failure);

const client = {
  marketingPreferences: mock<LegalClient["marketingPreferences"]>(() =>
    respond({
      result: { status: "unavailable" as const },
      invalidated,
    })
  ),
  saveMarketingPreferences: mock<LegalClient["saveMarketingPreferences"]>(() =>
    respond({ result: { status: "saved" as const }, invalidated })
  ),
  confirmMarketingManagement: mock<LegalClient["confirmMarketingManagement"]>(
    () =>
      respond({
        result: {
          outcome: { status: "confirmed" as const },
          cookieWrites: [
            { kind: "session" as const, token: "exchanged", expiresAt },
          ],
        },
        invalidated,
      })
  ),
  clearMarketingManagement: mock<LegalClient["clearMarketingManagement"]>(() =>
    respond({
      result: {
        outcome: { status: "cleared" as const },
        cookieWrites: [{ kind: "clear" as const }],
      },
      invalidated,
    })
  ),
  analyticsPreference: mock<LegalClient["analyticsPreference"]>(() =>
    respond({ status: "available" as const, granted: false })
  ),
  saveAnalyticsPreference: mock<LegalClient["saveAnalyticsPreference"]>(
    (payload) =>
      respond({
        result: {
          status: "recorded" as const,
          accountId: "synthetic-account",
          decidedAt,
          personAnonymisation: payload.granted
            ? null
            : { reason: "withdrawn-account" as const },
        },
        invalidated,
      })
  ),
  recordDeviceAnalyticsConsent: mock<
    LegalClient["recordDeviceAnalyticsConsent"]
  >(() => respond({ result: { withdrawnAt: decidedAt }, invalidated })),
  resolveSilentAnalyticsGrant: mock<LegalClient["resolveSilentAnalyticsGrant"]>(
    () => respond({ grantedAt: decidedAt })
  ),
} satisfies LegalClient;

const callers: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0][] = [];
const remote = mock(
  (
    caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (legal: LegalClient) => Effect.Effect<unknown, unknown>
  ) => {
    callers.push(caller);
    return run(client);
  }
);
const revalidate = mock(() => undefined);
const update = mock((_tag: string) => undefined);
const updatedTags: [string][] = invalidated.map((tag) => [tag]);
const afterResponse: Array<() => Promise<void>> = [];
const cookieValues = new Map<string, string>();
const cookieSet = mock(
  (name: string, value: string, options: { readonly maxAge?: number }) => {
    if (options.maxAge === 0) cookieValues.delete(name);
    else cookieValues.set(name, value);
  }
);
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieValues.get(name);
      return value === undefined ? undefined : { value };
    },
    set: cookieSet,
  }),
}));
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  revalidateTag: revalidate,
  updateTag: update,
}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: (callback: () => Promise<void>) => afterResponse.push(callback),
}));

const anonymised: string[] = [];
const originalAnonymisation = AnalyticsPersonAnonymisation.Live;
AnalyticsPersonAnonymisation.Live = Layer.mock(AnalyticsPersonAnonymisation, {
  anonymiseWithdrawnAccount: (accountId) =>
    Effect.sync(() => void anonymised.push(accountId)),
});
const { MarketingPreferences } = await import(
  "./marketing-preferences.service"
);
const originalManagementLive = MarketingPreferences.ManagementLive;
const localConfirm = mock(() =>
  Effect.succeed({ status: "confirmed" as const })
);
MarketingPreferences.ManagementLive = Layer.mock(MarketingPreferences, {
  confirm: localConfirm,
});
afterAll(() => {
  AnalyticsPersonAnonymisation.Live = originalAnonymisation;
  MarketingPreferences.ManagementLive = originalManagementLive;
});

const { marketingManagementCookieNames } = await import(
  "./marketing-management-cookies.service"
);
const transport = await import("./legal-transport.server");

const configWith = (setting: "local" | "rpc") =>
  ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      VERCEL_ENV: "production",
      WORKSPACE_LEGAL_TRANSPORT: setting,
    })
  );
const run = <A, E>(
  effect: Effect.Effect<A, E, CurrentWorkspaceRequestHeaders>,
  {
    cookie = "",
    setting = "rpc",
  }: { readonly cookie?: string; readonly setting?: "local" | "rpc" } = {}
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(
        CurrentWorkspaceRequestHeaders,
        new Headers({ cookie })
      ),
      Effect.provide(configWith(setting)),
      Effect.result
    )
  );

beforeEach(() => {
  failure = undefined;
  callers.length = 0;
  afterResponse.length = 0;
  anonymised.length = 0;
  cookieValues.clear();
  for (const fn of [
    ...Object.values(client),
    remote,
    revalidate,
    update,
    cookieSet,
    localConfirm,
  ]) {
    fn.mockClear();
  }
});

describe("marketing preferences over the legal RPC", () => {
  test("sends the browser's management cookies in the body and revalidates after the page", async () => {
    cookieValues.set(marketingManagementCookieNames.session, "raw-session");
    const state = await run(transport.readMarketingPreferences("cs-CZ"));
    expect(state).toEqual(Result.succeed({ status: "unavailable" }));
    expect(client.marketingPreferences).toHaveBeenCalledWith({
      management: { session: "raw-session" },
    });
    expect(callers[0]?.locale).toBe("cs-CZ");
    expect(revalidate).not.toHaveBeenCalled();
    for (const callback of afterResponse) await callback();
    expect(revalidate).toHaveBeenCalledWith(
      workspaceCacheTags.reservations,
      "max"
    );
  });

  test("saves with the published marketing document and updates the action's tags", async () => {
    const saved = await run(
      transport.saveMarketingPreferences({
        source: "account",
        context: "opaque",
        granted: true,
        locale: "en-US",
      })
    );
    expect(saved).toEqual(Result.succeed({ status: "saved" }));
    expect(client.saveMarketingPreferences).toHaveBeenCalledWith({
      source: "account",
      context: "opaque",
      granted: true,
      locale: "en-US",
      management: {},
      documentHash: getLegalDocumentVersion(
        "en-US",
        "marketing-communications"
      ),
    });
    expect(update).toHaveBeenCalledWith(workspaceCacheTags.reservations);
  });

  test("confirm installs the exchanged session the backend returned", async () => {
    cookieValues.set(marketingManagementCookieNames.pending, "raw-pending");
    const confirmed = await run(
      transport.confirmMarketingManagement({ context: "opaque" }, "en-US")
    );
    expect(confirmed).toEqual(Result.succeed({ status: "confirmed" }));
    expect(client.confirmMarketingManagement).toHaveBeenCalledWith({
      management: { pending: "raw-pending" },
      context: "opaque",
    });
    expect(cookieValues.get(marketingManagementCookieNames.session)).toBe(
      "exchanged"
    );
    expect(cookieValues.has(marketingManagementCookieNames.pending)).toBe(
      false
    );
    expect(cookieSet).toHaveBeenLastCalledWith(
      marketingManagementCookieNames.session,
      "exchanged",
      expect.objectContaining({ expires: new Date(expiresAt) })
    );
    expect(update.mock.calls).toEqual(updatedTags);
  });

  test("clear removes both management cookies", async () => {
    cookieValues.set(marketingManagementCookieNames.pending, "raw-pending");
    cookieValues.set(marketingManagementCookieNames.session, "raw-session");
    const cleared = await run(
      transport.clearMarketingManagement({ context: "opaque" }, "en-US")
    );
    expect(cleared).toEqual(Result.succeed({ status: "cleared" }));
    expect(cookieValues.size).toBe(0);
    expect(update.mock.calls).toEqual(updatedTags);
  });

  test("an unavailable backend fails as unavailable and writes no cookies", async () => {
    failure = new BackendUnavailable({ reason: "protocol" });
    const confirmed = await run(
      transport.confirmMarketingManagement({ context: "opaque" }, "en-US")
    );
    expect(Result.isFailure(confirmed) && confirmed.failure).toMatchObject({
      _tag: "MarketingPreferencesMutationError",
      reason: "unavailable",
    });
    expect(cookieSet).not.toHaveBeenCalled();
    failure = new LegalUnavailable();
    const read = await run(transport.readMarketingPreferences("en-US"));
    expect(Result.isFailure(read) && read.failure).toMatchObject({
      reason: "unavailable",
    });
  });

  test("the local transport stays in-process", async () => {
    const confirmed = await run(
      transport.confirmMarketingManagement({ context: "opaque" }, "en-US"),
      { setting: "local" }
    );
    expect(confirmed).toEqual(Result.succeed({ status: "confirmed" }));
    expect(localConfirm).toHaveBeenCalledWith({ context: "opaque" });
    expect(remote).not.toHaveBeenCalled();
  });
});

describe("analytics consent over the legal RPC", () => {
  test("reads the account's preference remotely", async () => {
    expect(
      await run(transport.readAccountAnalyticsPreference("en-US"))
    ).toEqual(Result.succeed({ status: "available", granted: false }));
  });

  test("a withdrawal queues the PostHog anonymisation on this edge", async () => {
    const saved = await run(
      transport.saveAccountAnalyticsPreference({
        granted: false,
        locale: "cs-CZ",
      })
    );
    const accountId = Schema.decodeSync(customerAccountIdSchema)(
      "synthetic-account"
    );
    expect(saved).toEqual(
      Result.succeed(
        Option.some({
          accountId,
          decidedAt: Temporal.Instant.from(decidedAt),
        })
      )
    );
    expect(client.saveAnalyticsPreference).toHaveBeenCalledWith({
      granted: false,
      locale: "cs-CZ",
      documentHash: getLegalDocumentVersion("cs-CZ", "privacy-policy"),
    });
    expect(anonymised).toEqual(["synthetic-account"]);
    expect(update.mock.calls).toEqual(updatedTags);
  });

  test("a grant queues no anonymisation", async () => {
    await run(
      transport.saveAccountAnalyticsPreference({
        granted: true,
        locale: "cs-CZ",
      })
    );
    expect(anonymised).toEqual([]);
  });

  test("sends the device's consent cookie choice with its notice version", async () => {
    const cookie = savedConsentCookie({
      categories: ["necessary", "analytics"],
      lastConsentTimestamp: "2026-06-01T08:00:00.000Z",
      languageCode: "cs",
    });
    const withdrawal = await run(
      transport.recordDeviceAnalyticsConsent({
        occasion: "hydration",
        locale: "en-US",
      }),
      { cookie }
    );
    expect(withdrawal).toEqual(
      Result.succeed(Option.some(Temporal.Instant.from(decidedAt)))
    );
    const [payload] = client.recordDeviceAnalyticsConsent.mock.calls[0] ?? [];
    expect(payload?.occasion).toBe("hydration");
    expect(update.mock.calls).toEqual(updatedTags);
    expect(payload?.choice).toMatchObject({ decision: "grant" });
    expect(payload?.choice?.documentHash).toBe(
      getLegalDocumentVersion(
        payload?.choice?.locale ?? "en-US",
        "privacy-policy"
      )
    );
  });

  test("a device without a consent cookie sends no choice", async () => {
    await run(
      transport.recordDeviceAnalyticsConsent({
        occasion: "banner_save",
        locale: "en-US",
      })
    );
    expect(client.recordDeviceAnalyticsConsent).toHaveBeenCalledWith({
      occasion: "banner_save",
      choice: null,
    });
  });

  test("a silent grant reports whether the device holds a consent cookie", async () => {
    const granted = await run(
      transport.resolveDeviceSilentAnalyticsGrant("en-US")
    );
    expect(granted).toEqual(
      Result.succeed(Option.some(Temporal.Instant.from(decidedAt)))
    );
    const [payload] = client.resolveSilentAnalyticsGrant.mock.calls[0] ?? [];
    expect(payload?.deviceHoldsConsentCookie).toBe(false);
    expect(payload?.privacyNoticeVersions["en-US"]).toBe(
      getLegalDocumentVersion("en-US", "privacy-policy")
    );
    await run(transport.resolveDeviceSilentAnalyticsGrant("en-US"), {
      cookie: savedConsentCookie({ categories: ["necessary"] }),
    });
    expect(
      client.resolveSilentAnalyticsGrant.mock.calls[1]?.[0]
        .deviceHoldsConsentCookie
    ).toBe(true);
  });

  test("an unavailable backend fails as the ledger being unavailable", async () => {
    failure = new BackendUnavailable({ reason: "protocol" });
    const read = await run(transport.readAccountAnalyticsPreference("en-US"));
    expect(Result.isFailure(read) && read.failure._tag).toBe(
      "AnalyticsConsentUnavailable"
    );
  });
});
