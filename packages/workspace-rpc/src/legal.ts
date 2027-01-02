import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { Mutation } from "./cache-tags";
import { CallerContext } from "./caller";

const Locale = Schema.Literals(supportedLocales);
const ManagementContext = Schema.NonEmptyString;
const Instant = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/)
);
const AnalyticsDecision = Schema.Literals(["grant", "withdraw"]);

/**
 * The e-mail-link management credentials the browser's cookies hold, sent
 * in the request body; a cookie the browser doesn't hold is left out.
 */
export const MarketingManagementCredentials = Schema.Struct({
  pending: Schema.optionalKey(Schema.String),
  session: Schema.optionalKey(Schema.String),
});

const ConsentStatus = Schema.Literals(["absent", "active", "withdrawn"]);

export const MarketingPreferencesState = Schema.Union([
  Schema.Struct({
    status: ConsentStatus,
    source: Schema.Literal("link"),
    context: Schema.String,
    dismissalContext: Schema.String,
  }),
  Schema.Struct({
    status: ConsentStatus,
    source: Schema.Literal("account"),
    context: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("pending-link"),
    context: Schema.String,
    dismissalContext: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("invalid-link"),
    dismissalContext: Schema.String,
  }),
  Schema.Struct({ status: Schema.Literal("unavailable") }),
]);

const MarketingPreferencesRejection = Schema.Struct({
  status: Schema.Literal("rejected"),
  reason: Schema.Literals([
    "invalid-link",
    "pending-confirmation-required",
    "stale-context",
  ]),
});

/**
 * A change to the browser's management cookies, in order, for the edge to
 * apply: install the exchanged session, or remove both credentials.
 */
export const MarketingManagementCookieWrite = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("session"),
    token: Schema.NonEmptyString,
    expiresAt: Instant,
  }),
  Schema.Struct({ kind: Schema.Literal("clear") }),
]);

const managementOutcome = <S extends string>(status: S) =>
  Schema.Struct({
    outcome: Schema.Union([
      Schema.Struct({ status: Schema.Literal(status) }),
      MarketingPreferencesRejection,
    ]),
    cookieWrites: Schema.Array(MarketingManagementCookieWrite),
  });

export const MarketingPreferencesRequest = Schema.Struct({
  management: MarketingManagementCredentials,
});

export const SaveMarketingPreferencesRequest = Schema.Struct({
  ...MarketingPreferencesRequest.fields,
  source: Schema.Literals(["link", "account"]),
  context: ManagementContext,
  granted: Schema.Boolean,
  locale: Locale,
  /** The version of the marketing document published in `locale`. */
  documentHash: Schema.NonEmptyString,
});

export const MarketingManagementRequest = Schema.Struct({
  ...MarketingPreferencesRequest.fields,
  context: ManagementContext,
});

const AnalyticsPreferenceState = Schema.Union([
  Schema.Struct({ status: Schema.Literal("signed-out") }),
  Schema.Struct({
    status: Schema.Literal("available"),
    granted: Schema.Boolean,
    /**
     * The signed-in account that holds the preference, from its verified
     * session. Absent only from an API released before the field.
     */
    accountId: Schema.optionalKey(Schema.NonEmptyString),
  }),
]);

export const SaveAnalyticsPreferenceRequest = Schema.Struct({
  granted: Schema.Boolean,
  locale: Locale,
  /** The version of the privacy notice published in `locale`. */
  documentHash: Schema.NonEmptyString,
});

/**
 * The account a preference was recorded for, and the anonymisation of its
 * PostHog person the edge requests after a withdrawal.
 */
const RecordedAnalyticsPreference = Schema.Union([
  Schema.Struct({ status: Schema.Literal("signed-out") }),
  Schema.Struct({
    status: Schema.Literal("recorded"),
    accountId: Schema.NonEmptyString,
    decidedAt: Instant,
    personAnonymisation: Schema.NullOr(
      Schema.Struct({ reason: Schema.Literal("withdrawn-account") })
    ),
  }),
]);

/** The analytics choice a device's consent cookie holds. */
export const DeviceAnalyticsChoice = Schema.Struct({
  decision: AnalyticsDecision,
  locale: Locale,
  decidedAt: Schema.NullOr(Instant),
  /** The version of the privacy notice published in `locale`. */
  documentHash: Schema.NonEmptyString,
});

export const RecordDeviceAnalyticsConsentRequest = Schema.Struct({
  occasion: Schema.Literals(["hydration", "banner_save"]),
  choice: Schema.NullOr(DeviceAnalyticsChoice),
});

export const SilentAnalyticsGrantRequest = Schema.Struct({
  deviceHoldsConsentCookie: Schema.Boolean,
  /** The privacy notice version now published in each locale. */
  privacyNoticeVersions: Schema.Record(Schema.String, Schema.NonEmptyString),
});

export class LegalUnavailable extends Schema.TaggedError<LegalUnavailable>()(
  "LegalUnavailable",
  {}
) {}

export class LegalRpcs extends RpcGroup.make(
  Rpc.make("Legal.marketingPreferences", {
    payload: MarketingPreferencesRequest,
    success: Mutation(MarketingPreferencesState),
    error: LegalUnavailable,
  }),
  Rpc.make("Legal.saveMarketingPreferences", {
    payload: SaveMarketingPreferencesRequest,
    success: Mutation(
      Schema.Union([
        Schema.Struct({ status: Schema.Literal("saved") }),
        MarketingPreferencesRejection,
      ])
    ),
    error: LegalUnavailable,
  }),
  Rpc.make("Legal.confirmMarketingManagement", {
    payload: MarketingManagementRequest,
    success: Mutation(managementOutcome("confirmed")),
    error: LegalUnavailable,
  }),
  Rpc.make("Legal.clearMarketingManagement", {
    payload: MarketingManagementRequest,
    success: Mutation(managementOutcome("cleared")),
    error: LegalUnavailable,
  }),
  Rpc.make("Legal.analyticsPreference", {
    payload: Schema.Struct({}),
    success: AnalyticsPreferenceState,
    error: LegalUnavailable,
  }),
  Rpc.make("Legal.saveAnalyticsPreference", {
    payload: SaveAnalyticsPreferenceRequest,
    success: Mutation(RecordedAnalyticsPreference),
    error: LegalUnavailable,
  }),
  Rpc.make("Legal.recordDeviceAnalyticsConsent", {
    payload: RecordDeviceAnalyticsConsentRequest,
    success: Mutation(Schema.Struct({ withdrawnAt: Schema.NullOr(Instant) })),
    error: LegalUnavailable,
  }),
  Rpc.make("Legal.resolveSilentAnalyticsGrant", {
    payload: SilentAnalyticsGrantRequest,
    success: Schema.Struct({ grantedAt: Schema.NullOr(Instant) }),
    error: LegalUnavailable,
  })
).middleware(CallerContext) {}
