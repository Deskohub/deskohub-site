import { describe, expect, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { LegalRpcs, layerCallerContextClient } from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import {
  type CustomerAccountSession,
  CustomerAuthentication,
} from "../account/backend/customer-authentication.service";
import {
  type AnalyticsConsentDecisionRecord,
  AnalyticsConsentLedger,
  type AnalyticsConsentMirrorRecord,
} from "./backend/analytics-consent-ledger";
import type { MarketingConsentRecord } from "./backend/marketing-consent-ledger";
import {
  MarketingManagementError,
  MarketingManagementService,
} from "./backend/marketing-management.service";
import {
  getAccountMarketingManagementContext,
  getLinkMarketingManagementContext,
  getMarketingManagementDismissalContext,
  getPendingMarketingManagementContext,
} from "./backend/marketing-preferences-authority";
import { PublishedMarketingConsentLedger } from "./backend/published-marketing-consent-ledger";
import { makeLegalRpcHandlers } from "./legal-rpc-handlers";

const accountId = Schema.decodeSync(customerAccountIdSchema)(
  "synthetic-account"
);
const customerId = Schema.decodeSync(DotyposCustomerIdSchema)("424242");
const linkCustomerId = Schema.decodeSync(DotyposCustomerIdSchema)("515151");
const pending = "p".repeat(43);
const session = "s".repeat(43);
const exchanged = "e".repeat(43);
const expiresAt = new Date("2026-06-11T09:30:00.000Z");
const decidedAt = Temporal.Instant.from("2026-06-10T09:30:00.123Z");

const customerSession: CustomerAccountSession = {
  accountId,
  email: testEmailAddress("legal-rpc"),
  deletionRequested: false,
  displayName: null,
  accountCreatedAt: decidedAt,
  accountUpdatedAt: decidedAt,
};

const makeLegalClient = () => RpcTest.makeClient(LegalRpcs);
type LegalClient = Effect.Success<ReturnType<typeof makeLegalClient>>;

type Scenario = {
  readonly signedIn?: boolean;
  readonly deletionRequested?: boolean;
  readonly exchange?: "ok" | "invalid";
  readonly currentDecision?: "grant" | "withdraw";
  readonly currentDocument?: string;
};

const harness = (scenario: Scenario = {}) => {
  const marketing: Array<MarketingConsentRecord & { documentHash: string }> =
    [];
  const analytics: Array<
    (AnalyticsConsentDecisionRecord | AnalyticsConsentMirrorRecord) & {
      readonly documentHash: string;
    }
  > = [];
  const revoked: string[] = [];
  const signedIn = scenario.signedIn ?? true;
  const handlers = makeLegalRpcHandlers({
    currentAccount: Layer.mock(CurrentCustomerAccount, {
      resolve: Effect.succeed(
        signedIn
          ? {
              kind: "linked" as const,
              account: { accountId, dotyposCustomerId: customerId },
              autoLinked: false,
              session: customerSession,
              reviewMarker: "absent" as const,
            }
          : { kind: "signed-out" as const }
      ),
    }),
    authentication: Layer.succeed(CustomerAuthentication, {
      currentUser: Effect.succeed(
        signedIn
          ? {
              ...customerSession,
              deletionRequested: scenario.deletionRequested ?? false,
            }
          : null
      ),
    }),
    management: Layer.mock(MarketingManagementService, {
      resolve: (raw) =>
        raw === session
          ? Effect.succeed(linkCustomerId)
          : Effect.fail(
              new MarketingManagementError({ reason: "invalid_credential" })
            ),
      exchange: (raw) =>
        raw === pending && scenario.exchange !== "invalid"
          ? Effect.succeed({ token: exchanged, expiresAt })
          : Effect.fail(
              new MarketingManagementError({ reason: "invalid_credential" })
            ),
      revoke: (raw) => Effect.sync(() => void revoked.push(raw)),
    }),
    marketingLedger: (documentHash) =>
      Layer.mock(PublishedMarketingConsentLedger, {
        status: () => Effect.succeed("active"),
        record: (input) =>
          Effect.sync(() => {
            marketing.push({ ...input, documentHash: documentHash() });
          }),
      }),
    analyticsLedger: (documentHash) =>
      Layer.mock(AnalyticsConsentLedger, {
        privacyNoticeVersion: (locale) =>
          Effect.sync(() => documentHash(locale)),
        record: (input) =>
          Effect.sync(() => {
            analytics.push({
              ...input,
              documentHash: documentHash(input.locale),
            });
            return decidedAt;
          }),
        mirror: (input) =>
          Effect.sync(() => {
            analytics.push({
              ...input,
              documentHash: documentHash(input.locale),
            });
            return false;
          }),
        currentDecision: () =>
          Effect.succeed(
            Option.map(
              Option.fromNullishOr(scenario.currentDecision),
              (decision) => ({
                decision,
                documentHash: scenario.currentDocument ?? "privacy-v2",
                locale: "cs-CZ" as const,
                decidedAt,
                source: "preference" as const,
                accountId,
              })
            )
          ),
      }),
  });
  const run = <A, E>(use: (client: LegalClient) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      makeLegalClient().pipe(
        Effect.flatMap(use),
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            handlers,
            CallerContextLive,
            layerCallerContextClient({
              correlationId: crypto.randomUUID(),
              locale: "cs-CZ",
              clientAddress: Option.none(),
              userAgent: Option.none(),
            })
          )
        )
      )
    );
  return { run, marketing, analytics, revoked };
};

describe("legal marketing preferences RPCs", () => {
  test("reads the signed-in account's preference without management cookies", async () => {
    const { run } = harness();
    const state = await run((client) =>
      client["Legal.marketingPreferences"]({ management: {} })
    );
    expect(state).toEqual({
      result: {
        status: "active",
        source: "account",
        context: getAccountMarketingManagementContext(accountId, customerId),
      },
      invalidated: [],
    });
  });

  test("an e-mail-link session outranks the signed-in account", async () => {
    const { run } = harness();
    const state = await run((client) =>
      client["Legal.marketingPreferences"]({ management: { session } })
    );
    expect(state.result).toEqual({
      status: "active",
      source: "link",
      context: getLinkMarketingManagementContext(session, linkCustomerId),
      dismissalContext: getMarketingManagementDismissalContext({
        pending: undefined,
        session,
      }),
    });
  });

  test("a pending link is shown but never exchanged by a read", async () => {
    const { run } = harness();
    const state = await run((client) =>
      client["Legal.marketingPreferences"]({ management: { pending } })
    );
    expect(state.result).toEqual({
      status: "pending-link",
      context: getPendingMarketingManagementContext(pending),
      dismissalContext: getMarketingManagementDismissalContext({
        pending,
        session: undefined,
      }),
    });
  });

  test("an invalid pending link never falls through to the account", async () => {
    const { run } = harness();
    const state = await run((client) =>
      client["Legal.marketingPreferences"]({
        management: { pending: "invalid" },
      })
    );
    expect(state.result.status).toBe("invalid-link");
  });

  test("saves for the authority and document the form was rendered for", async () => {
    const { run, marketing } = harness();
    const context = getLinkMarketingManagementContext(session, linkCustomerId);
    const saved = await run((client) =>
      client["Legal.saveMarketingPreferences"]({
        management: { session },
        source: "link",
        context,
        granted: false,
        locale: "en-US",
        documentHash: "marketing-v3",
      })
    );
    expect(saved).toEqual({ result: { status: "saved" }, invalidated: [] });
    expect(marketing).toEqual([
      {
        customerId: linkCustomerId,
        locale: "en-US",
        choice: "withdraw",
        documentHash: "marketing-v3",
      },
    ]);
  });

  test("rejects a save while a pending link awaits confirmation", async () => {
    const { run, marketing } = harness();
    const saved = await run((client) =>
      client["Legal.saveMarketingPreferences"]({
        management: { pending },
        source: "link",
        context: getPendingMarketingManagementContext(pending),
        granted: true,
        locale: "cs-CZ",
        documentHash: "marketing-v3",
      })
    );
    expect(saved.result).toEqual({
      status: "rejected",
      reason: "pending-confirmation-required",
    });
    expect(marketing).toEqual([]);
  });

  test("confirm returns the exchanged session for the edge to install", async () => {
    const { run } = harness();
    const confirmed = await run((client) =>
      client["Legal.confirmMarketingManagement"]({
        management: { pending },
        context: getPendingMarketingManagementContext(pending),
      })
    );
    expect(confirmed).toEqual({
      result: {
        outcome: { status: "confirmed" },
        cookieWrites: [
          {
            kind: "session",
            token: exchanged,
            expiresAt: expiresAt.toISOString(),
          },
        ],
      },
      invalidated: [],
    });
  });

  test("confirm of a stale or rejected link writes no cookies", async () => {
    const stale = await harness().run((client) =>
      client["Legal.confirmMarketingManagement"]({
        management: { pending },
        context: "stale",
      })
    );
    expect(stale.result).toEqual({
      outcome: { status: "rejected", reason: "stale-context" },
      cookieWrites: [],
    });
    const invalid = await harness({ exchange: "invalid" }).run((client) =>
      client["Legal.confirmMarketingManagement"]({
        management: { pending },
        context: getPendingMarketingManagementContext(pending),
      })
    );
    expect(invalid.result).toEqual({
      outcome: { status: "rejected", reason: "invalid-link" },
      cookieWrites: [],
    });
  });

  test("clear revokes the session and returns the cookie clearing", async () => {
    const { run, revoked } = harness();
    const management = { pending, session };
    const cleared = await run((client) =>
      client["Legal.clearMarketingManagement"]({
        management,
        context: getMarketingManagementDismissalContext(management),
      })
    );
    expect(cleared.result).toEqual({
      outcome: { status: "cleared" },
      cookieWrites: [{ kind: "clear" }],
    });
    expect(revoked).toEqual([session]);
  });
});

describe("legal analytics consent RPCs", () => {
  test("reads the account's preference, signed out without a session", async () => {
    expect(
      await harness({ currentDecision: "grant" }).run((client) =>
        client["Legal.analyticsPreference"]({})
      )
    ).toEqual({ status: "available", granted: true, accountId });
    expect(
      await harness({ signedIn: false }).run((client) =>
        client["Legal.analyticsPreference"]({})
      )
    ).toEqual({ status: "signed-out" });
    expect(
      await harness({ deletionRequested: true }).run((client) =>
        client["Legal.analyticsPreference"]({})
      )
    ).toEqual({ status: "signed-out" });
  });

  test("a withdrawal is recorded and returns the anonymisation for the edge to queue", async () => {
    const { run, analytics } = harness();
    const saved = await run((client) =>
      client["Legal.saveAnalyticsPreference"]({
        granted: false,
        locale: "en-US",
        documentHash: "privacy-en",
      })
    );
    expect(saved.result).toEqual({
      status: "recorded",
      accountId,
      decidedAt: decidedAt.toString(),
      personAnonymisation: { reason: "withdrawn-account" },
    });
    expect(analytics).toEqual([
      {
        accountId,
        decision: "withdraw",
        locale: "en-US",
        source: "preference",
        documentHash: "privacy-en",
      },
    ]);
  });

  test("a grant requests no anonymisation; signed out records nothing", async () => {
    const granted = await harness().run((client) =>
      client["Legal.saveAnalyticsPreference"]({
        granted: true,
        locale: "cs-CZ",
        documentHash: "privacy-cs",
      })
    );
    expect(granted.result).toMatchObject({ personAnonymisation: null });
    const signedOut = harness({ signedIn: false });
    expect(
      (
        await signedOut.run((client) =>
          client["Legal.saveAnalyticsPreference"]({
            granted: false,
            locale: "cs-CZ",
            documentHash: "privacy-cs",
          })
        )
      ).result
    ).toEqual({ status: "signed-out" });
    expect(signedOut.analytics).toEqual([]);
  });

  test("hydration mirrors the device choice and propagates a newer withdrawal", async () => {
    const { run, analytics } = harness({ currentDecision: "withdraw" });
    const recorded = await run((client) =>
      client["Legal.recordDeviceAnalyticsConsent"]({
        occasion: "hydration",
        choice: {
          decision: "grant",
          locale: "cs-CZ",
          decidedAt: "2026-06-01T08:00:00Z",
          documentHash: "privacy-cs",
        },
      })
    );
    expect(recorded.result).toEqual({ withdrawnAt: decidedAt.toString() });
    expect(analytics).toEqual([
      {
        accountId,
        decision: "grant",
        locale: "cs-CZ",
        decidedAt: Option.some(Temporal.Instant.from("2026-06-01T08:00:00Z")),
        source: "hydration_mirror",
        documentHash: "privacy-cs",
      },
    ]);
  });

  test("a banner save records the choice now and propagates nothing", async () => {
    const { run, analytics } = harness({ currentDecision: "withdraw" });
    const recorded = await run((client) =>
      client["Legal.recordDeviceAnalyticsConsent"]({
        occasion: "banner_save",
        choice: {
          decision: "withdraw",
          locale: "en-US",
          decidedAt: null,
          documentHash: "privacy-en",
        },
      })
    );
    expect(recorded.result).toEqual({ withdrawnAt: null });
    expect(analytics).toEqual([
      {
        accountId,
        decision: "withdraw",
        locale: "en-US",
        source: "banner",
        documentHash: "privacy-en",
      },
    ]);
  });

  test("a device without a choice records nothing", async () => {
    const { run, analytics } = harness({ currentDecision: "withdraw" });
    const recorded = await run((client) =>
      client["Legal.recordDeviceAnalyticsConsent"]({
        occasion: "hydration",
        choice: null,
      })
    );
    expect(recorded.result).toEqual({ withdrawnAt: null });
    expect(analytics).toEqual([]);
  });

  test("a silent grant needs no device cookie and a grant for the current notice", async () => {
    const versions = { "cs-CZ": "privacy-v2" };
    const grant = harness({ currentDecision: "grant" });
    expect(
      await grant.run((client) =>
        client["Legal.resolveSilentAnalyticsGrant"]({
          deviceHoldsConsentCookie: false,
          privacyNoticeVersions: versions,
        })
      )
    ).toEqual({ grantedAt: decidedAt.toString() });
    expect(
      await grant.run((client) =>
        client["Legal.resolveSilentAnalyticsGrant"]({
          deviceHoldsConsentCookie: true,
          privacyNoticeVersions: versions,
        })
      )
    ).toEqual({ grantedAt: null });
    expect(
      await harness({
        currentDecision: "grant",
        currentDocument: "privacy-v1",
      }).run((client) =>
        client["Legal.resolveSilentAnalyticsGrant"]({
          deviceHoldsConsentCookie: false,
          privacyNoticeVersions: versions,
        })
      )
    ).toEqual({ grantedAt: null });
  });
});
