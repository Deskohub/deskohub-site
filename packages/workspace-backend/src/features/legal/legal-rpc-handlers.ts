import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  LegalRpcs,
  LegalUnavailable,
  type MarketingManagementCredentials,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option } from "effect";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import type { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import type { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { rpcCurrentCustomerAccount } from "../account/backend/rpc-current-customer-account";
import { checkoutAccountAuthentication } from "../checkout/checkout-discount-runtime";
import {
  readAnalyticsPreference,
  recordAnalyticsPreference,
  recordSignedInDeviceChoice,
  resolveSignedInSilentGrant,
} from "./backend/analytics-consent-decisions";
import { AnalyticsConsentLedger } from "./backend/analytics-consent-ledger";
import { MarketingManagementService } from "./backend/marketing-management.service";
import {
  MarketingManagementCookies,
  type MarketingManagementCookieWrite,
} from "./backend/marketing-management-cookies";
import { MarketingPreferences } from "./backend/marketing-preferences.service";
import { PublishedMarketingConsentLedger } from "./backend/published-marketing-consent-ledger";

/**
 * The document a read is bound to: reads never record a choice, so a record
 * through it is a defect rather than a choice stored against no document.
 */
const noRecordedDocument = (): string => {
  throw new Error("A legal read recorded a consent choice");
};

const unavailable = () => new LegalUnavailable();

const presentedCredentials = (
  management: typeof MarketingManagementCredentials.Type
) => ({ pending: management.pending, session: management.session });

const encodeCookieWrite = (write: MarketingManagementCookieWrite) =>
  write.kind === "clear"
    ? { kind: "clear" as const }
    : {
        kind: "session" as const,
        token: write.token,
        expiresAt: write.expiresAt.toISOString(),
      };

/**
 * What the legal RPCs read and record through: the caller's account and
 * session, the management credential store, and the consent ledgers bound
 * to the document version the edge sent.
 */
export interface LegalRpcDependencies<E, R> {
  readonly currentAccount: Layer.Layer<CurrentCustomerAccount, E, R>;
  readonly authentication: Layer.Layer<CustomerAuthentication, E, R>;
  readonly management: Layer.Layer<MarketingManagementService, E, R>;
  readonly marketingLedger: (
    documentHash: () => string
  ) => Layer.Layer<PublishedMarketingConsentLedger, E, R>;
  readonly analyticsLedger: (
    documentHash: (locale: Locale) => string
  ) => Layer.Layer<AnalyticsConsentLedger, E, R>;
}

const instant = (value: Temporal.Instant) => value.toString();

export const makeLegalRpcHandlers = <E, R>(
  dependencies: LegalRpcDependencies<E, R>
) => {
  /**
   * Runs a marketing-preferences operation against the credentials the
   * caller presented, and returns its outcome with the cookie changes it
   * made, for the edge to apply to the browser.
   */
  const withPresentedManagement = <A, E, R2>(
    management: typeof MarketingManagementCredentials.Type,
    operation: (
      preferences: MarketingPreferences["Service"]
    ) => Effect.Effect<A, E, R2>
  ) =>
    Effect.gen(function* () {
      const cookies = yield* MarketingManagementCookies.presented(
        presentedCredentials(management)
      );
      const outcome = yield* Effect.flatMap(
        MarketingPreferences,
        operation
      ).pipe(
        Effect.provide(
          MarketingPreferences.Default.pipe(
            Layer.provide(
              Layer.mergeAll(cookies.layer, dependencies.management)
            )
          )
        )
      );
      const writes = yield* cookies.writes;
      return { outcome, cookieWrites: writes.map(encodeCookieWrite) };
    });

  const marketingAccount = (documentHash: () => string) =>
    Layer.mergeAll(
      dependencies.currentAccount,
      dependencies.marketingLedger(documentHash)
    );

  const analyticsSession = (documentHash: (locale: Locale) => string) =>
    Layer.mergeAll(
      dependencies.authentication,
      dependencies.analyticsLedger(documentHash)
    );

  return LegalRpcs.toLayer(
    LegalRpcs.of({
      "Legal.marketingPreferences": ({ management }) =>
        collectCacheInvalidation(
          withPresentedManagement(management, (preferences) => preferences.read)
        ).pipe(
          Effect.map(({ result, invalidated }) => ({
            result: result.outcome,
            invalidated,
          })),
          Effect.provide(marketingAccount(noRecordedDocument)),
          Effect.mapError(unavailable)
        ),
      "Legal.saveMarketingPreferences": ({
        management,
        documentHash,
        ...input
      }) =>
        collectCacheInvalidation(
          withPresentedManagement(management, (preferences) =>
            preferences.save(input)
          )
        ).pipe(
          Effect.map(({ result, invalidated }) => ({
            result: result.outcome,
            invalidated,
          })),
          Effect.provide(marketingAccount(() => documentHash)),
          Effect.mapError(unavailable)
        ),
      "Legal.confirmMarketingManagement": ({ management, context }) =>
        collectCacheInvalidation(
          withPresentedManagement(management, (preferences) =>
            preferences.confirm({ context })
          )
        ).pipe(Effect.mapError(unavailable)),
      "Legal.clearMarketingManagement": ({ management, context }) =>
        collectCacheInvalidation(
          withPresentedManagement(management, (preferences) =>
            preferences.clear({ context })
          )
        ).pipe(Effect.mapError(unavailable)),
      "Legal.analyticsPreference": () =>
        readAnalyticsPreference().pipe(
          Effect.provide(analyticsSession(noRecordedDocument)),
          Effect.mapError(unavailable)
        ),
      "Legal.saveAnalyticsPreference": ({ granted, locale, documentHash }) =>
        collectCacheInvalidation(
          recordAnalyticsPreference({ granted, locale }).pipe(
            Effect.map(
              Option.match({
                onNone: () => ({ status: "signed-out" as const }),
                onSome: ({ accountId, decidedAt }) => ({
                  status: "recorded" as const,
                  accountId,
                  decidedAt: instant(decidedAt),
                  personAnonymisation: granted
                    ? null
                    : { reason: "withdrawn-account" as const },
                }),
              })
            )
          )
        ).pipe(
          Effect.provide(analyticsSession(() => documentHash)),
          Effect.mapError(unavailable)
        ),
      "Legal.recordDeviceAnalyticsConsent": ({ occasion, choice }) =>
        collectCacheInvalidation(
          recordSignedInDeviceChoice({
            occasion,
            choice: Option.map(
              Option.fromNullishOr(choice),
              ({ decision, locale, decidedAt }) => ({
                decision,
                locale,
                decidedAt: Option.map(
                  Option.fromNullishOr(decidedAt),
                  (value) => Temporal.Instant.from(value)
                ),
              })
            ),
          }).pipe(
            Effect.map((withdrawnAt) => ({
              withdrawnAt: Option.getOrNull(Option.map(withdrawnAt, instant)),
            }))
          )
        ).pipe(
          Effect.provide(
            analyticsSession(() => choice?.documentHash ?? noRecordedDocument())
          ),
          Effect.mapError(unavailable)
        ),
      "Legal.resolveSilentAnalyticsGrant": ({
        deviceHoldsConsentCookie,
        privacyNoticeVersions,
      }) =>
        resolveSignedInSilentGrant({
          deviceHoldsConsentCookie,
        }).pipe(
          Effect.map((grantedAt) => ({
            grantedAt: Option.getOrNull(Option.map(grantedAt, instant)),
          })),
          // No stored version matches a notice the website doesn't publish.
          Effect.provide(
            analyticsSession((locale) => privacyNoticeVersions[locale] ?? "")
          ),
          Effect.mapError(unavailable)
        ),
    })
  );
};

export const LegalRpcHandlers = makeLegalRpcHandlers({
  currentAccount: rpcCurrentCustomerAccount,
  authentication: checkoutAccountAuthentication,
  management: MarketingManagementService.Default,
  marketingLedger: PublishedMarketingConsentLedger.forDocument,
  analyticsLedger: AnalyticsConsentLedger.withPrivacyDocument,
});
