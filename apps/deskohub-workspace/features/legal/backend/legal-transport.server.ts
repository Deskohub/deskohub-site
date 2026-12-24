import "server-only";

import type { MarketingManagementCookieWrite } from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { revalidateTag, updateTag } from "next/cache";
import { after } from "next/server";
import { AnalyticsPersonAnonymisation } from "@/features/account/backend/analytics-person-anonymisation";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { anonymisePerson } from "@/features/account/backend/person-anonymisation.server";
import {
  CustomerAccountAccessError,
  customerAccountIdSchema,
} from "@/features/account/customer-account";
import type { Locale } from "@/features/i18n";
import { getLegalDocumentVersion } from "@/features/legal/document-version";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { legalBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import type { MarketingPreferencesState } from "../marketing-preferences";
import {
  AnalyticsConsentLedger,
  AnalyticsConsentUnavailable,
} from "./analytics-consent-ledger";
import {
  cookieAnalyticsChoiceOf,
  deviceHoldsConsentCookie,
  publishedPrivacyNoticeVersion,
  publishedPrivacyNoticeVersions,
  recordSignedInDeviceAnalyticsConsent,
  resolveSilentAnalyticsGrant,
} from "./analytics-consent-mirror";
import {
  readAnalyticsPreference,
  saveAnalyticsPreference,
} from "./analytics-consent-preference";
import { MarketingManagementCookies } from "./marketing-management-cookies.service";
import {
  MarketingPreferences,
  MarketingPreferencesMutationError,
  type SaveMarketingPreferencesInput,
} from "./marketing-preferences.service";

const analyticsLayer = Layer.mergeAll(
  AnalyticsConsentLedger.Live,
  CustomerAuthentication.Default
);

const customerCaller = (locale: Locale) =>
  Effect.map(currentRequestHeaders, (headers) =>
    RequestCaller.customer(headers, locale)
  );

const presentedManagement = MarketingManagementCookies.pipe(
  Effect.flatMap((cookies) => cookies.read),
  Effect.map(({ pending, session }) => ({
    ...(pending !== undefined && { pending }),
    ...(session !== undefined && { session }),
  })),
  Effect.provide(MarketingManagementCookies.Default)
);

/** Applies the remote operation's cookie changes to the browser, in order. */
const applyCookieWrites = (
  writes: ReadonlyArray<typeof MarketingManagementCookieWrite.Type>
) =>
  Effect.flatMap(MarketingManagementCookies, (cookies) =>
    Effect.forEach(
      writes,
      (write) =>
        write.kind === "clear"
          ? cookies.clear
          : cookies.setSession({
              token: write.token,
              expiresAt: new Date(write.expiresAt),
            }),
      { discard: true }
    )
  ).pipe(Effect.provide(MarketingManagementCookies.Default));

/** Expires the remote operation's cache tags from a Server Action. */
const updateTags = (invalidated: ReadonlyArray<string>) =>
  Effect.sync(() => {
    for (const tag of invalidated) updateTag(tag);
  });

/** Expires the remote read's cache tags after the page's response. */
const revalidateTagsAfterResponse = (invalidated: ReadonlyArray<string>) =>
  Effect.sync(() => {
    if (invalidated.length === 0) return;
    after(() => {
      for (const tag of invalidated) revalidateTag(tag, "max");
    });
  });

/**
 * Keeps a marketing-preferences failure, and reports any other, such as an
 * unreachable backend, as the preferences being unavailable.
 */
const asMarketingFailure = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  self.pipe(
    Effect.mapError((error) =>
      error instanceof MarketingPreferencesMutationError
        ? error
        : MarketingPreferencesMutationError.unavailable()
    )
  );

const marketingPreferences = <A, E, R>(
  use: (preferences: MarketingPreferences["Service"]) => Effect.Effect<A, E, R>
) => Effect.flatMap(MarketingPreferences, use);

/** The marketing preferences the request's authority may manage. */
export const readMarketingPreferences = Effect.fnUntraced(function* (
  locale: Locale
) {
  const { transport, preview } = yield* legalBackend;
  if (transport === "local") {
    return yield* marketingPreferences((preferences) => preferences.read).pipe(
      Effect.provide(MarketingPreferences.Live)
    );
  }

  const management = yield* presentedManagement;
  const caller = yield* customerCaller(locale);
  const { result, invalidated } = yield* withWorkspaceRpcClient(
    caller,
    preview,
    (client) => client.marketingPreferences({ management }),
    "protected-reservation"
  );
  yield* revalidateTagsAfterResponse(invalidated);
  return result satisfies MarketingPreferencesState;
}, asMarketingFailure);

/** Saves the marketing choice for the authority the form was rendered for. */
export const saveMarketingPreferences = Effect.fnUntraced(function* (
  input: SaveMarketingPreferencesInput
) {
  const { transport, preview } = yield* legalBackend;
  if (transport === "local") {
    return yield* marketingPreferences((preferences) =>
      preferences.save(input)
    ).pipe(Effect.provide(MarketingPreferences.Live));
  }

  const management = yield* presentedManagement;
  const caller = yield* customerCaller(input.locale);
  const { result, invalidated } = yield* withWorkspaceRpcClient(
    caller,
    preview,
    (client) =>
      client.saveMarketingPreferences({
        source: input.source,
        context: input.context,
        granted: input.granted,
        locale: input.locale,
        management,
        documentHash: getLegalDocumentVersion(
          input.locale,
          "marketing-communications"
        ),
      }),
    "protected-reservation"
  );
  yield* updateTags(invalidated);
  return result;
}, asMarketingFailure);

/** The remote caller and presented credentials for a management change. */
const remoteManagement = Effect.fnUntraced(function* (
  input: { readonly context: string },
  locale: Locale
) {
  const { preview } = yield* legalBackend;
  const management = yield* presentedManagement;
  const caller = yield* customerCaller(locale);
  return {
    caller,
    preview,
    request: { management, context: input.context },
  };
});

/** Applies a remote management change's cookies and cache tags. */
const settleRemoteManagement = Effect.fnUntraced(function* <Outcome>({
  result,
  invalidated,
}: {
  readonly result: {
    readonly outcome: Outcome;
    readonly cookieWrites: ReadonlyArray<
      typeof MarketingManagementCookieWrite.Type
    >;
  };
  readonly invalidated: ReadonlyArray<string>;
}) {
  yield* applyCookieWrites(result.cookieWrites);
  yield* updateTags(invalidated);
  return result.outcome;
});

/** Exchanges the pending e-mail link for a management session. */
export const confirmMarketingManagement = Effect.fnUntraced(function* (
  input: { readonly context: string },
  locale: Locale
) {
  const { transport } = yield* legalBackend;
  if (transport === "local") {
    return yield* marketingPreferences((preferences) =>
      preferences.confirm(input)
    ).pipe(Effect.provide(MarketingPreferences.ManagementLive));
  }
  const { caller, preview, request } = yield* remoteManagement(input, locale);
  return yield* withWorkspaceRpcClient(
    caller,
    preview,
    (client) => client.confirmMarketingManagement(request),
    "protected-reservation"
  ).pipe(Effect.flatMap(settleRemoteManagement));
}, asMarketingFailure);

/** Revokes the browser's e-mail-link management and clears its cookies. */
export const clearMarketingManagement = Effect.fnUntraced(function* (
  input: { readonly context: string },
  locale: Locale
) {
  const { transport } = yield* legalBackend;
  if (transport === "local") {
    return yield* marketingPreferences((preferences) =>
      preferences.clear(input)
    ).pipe(Effect.provide(MarketingPreferences.ManagementLive));
  }
  const { caller, preview, request } = yield* remoteManagement(input, locale);
  return yield* withWorkspaceRpcClient(
    caller,
    preview,
    (client) => client.clearMarketingManagement(request),
    "protected-reservation"
  ).pipe(Effect.flatMap(settleRemoteManagement));
}, asMarketingFailure);

/**
 * Keeps the ledger's and the session's own failures, and reports any other,
 * such as an unreachable backend, as the ledger being unavailable.
 */
const asAnalyticsFailure = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  self.pipe(
    Effect.mapError((error) =>
      error instanceof AnalyticsConsentUnavailable ||
      error instanceof CustomerAccountAccessError
        ? error
        : new AnalyticsConsentUnavailable({ cause: error })
    )
  );

const requestCookieHeader = Effect.map(
  currentRequestHeaders,
  (headers) => headers.get("cookie") ?? ""
);

/** The signed-in account's analytics preference for account preferences. */
export const readAccountAnalyticsPreference = Effect.fnUntraced(function* (
  locale: Locale
) {
  const { transport, preview } = yield* legalBackend;
  if (transport === "local") {
    return yield* readAnalyticsPreference().pipe(
      Effect.provide(analyticsLayer)
    );
  }
  const caller = yield* customerCaller(locale);
  return yield* withWorkspaceRpcClient(caller, preview, (client) =>
    client.analyticsPreference()
  );
}, asAnalyticsFailure);

/**
 * Records the signed-in account's analytics preference; a withdrawal also
 * requests the anonymisation of the account's PostHog person, from this
 * edge's queue in either transport.
 */
export const saveAccountAnalyticsPreference = Effect.fnUntraced(
  function* (input: { readonly granted: boolean; readonly locale: Locale }) {
    const { transport, preview } = yield* legalBackend;
    if (transport === "local") {
      return yield* saveAnalyticsPreference(input).pipe(
        Effect.provide(
          Layer.mergeAll(analyticsLayer, AnalyticsPersonAnonymisation.Live)
        )
      );
    }
    const caller = yield* customerCaller(input.locale);
    const documentHash = yield* publishedPrivacyNoticeVersion(input.locale);
    const { result, invalidated } = yield* withWorkspaceRpcClient(
      caller,
      preview,
      (client) =>
        client.saveAnalyticsPreference({
          granted: input.granted,
          locale: input.locale,
          documentHash,
        }),
      "protected-reservation"
    );
    yield* updateTags(invalidated);
    if (result.status === "signed-out") return Option.none();
    const accountId = yield* Schema.decodeEffect(customerAccountIdSchema)(
      result.accountId
    );
    if (result.personAnonymisation !== null) {
      yield* anonymisePerson({ ...result.personAnonymisation, accountId });
    }
    return Option.some({
      accountId,
      decidedAt: Temporal.Instant.from(result.decidedAt),
    });
  },
  asAnalyticsFailure
);

/**
 * Records this device's consent cookie choice for the signed-in account, and
 * returns the account's withdrawal the device must take, if any.
 */
export const recordDeviceAnalyticsConsent = Effect.fnUntraced(
  function* (input: {
    readonly occasion: "hydration" | "banner_save";
    readonly locale: Locale;
  }) {
    const { transport, preview } = yield* legalBackend;
    if (transport === "local") {
      return yield* recordSignedInDeviceAnalyticsConsent(input).pipe(
        Effect.provide(analyticsLayer)
      );
    }
    const cookieHeader = yield* requestCookieHeader;
    const choice = Option.getOrNull(
      cookieAnalyticsChoiceOf({ cookieHeader, locale: input.locale })
    );
    const deviceChoice = choice && {
      decision: choice.decision,
      locale: choice.locale,
      decidedAt: Option.getOrNull(
        Option.map(choice.decidedAt, (instant) => instant.toString())
      ),
      documentHash: yield* publishedPrivacyNoticeVersion(choice.locale),
    };
    const caller = yield* customerCaller(input.locale);
    const { result, invalidated } = yield* withWorkspaceRpcClient(
      caller,
      preview,
      (client) =>
        client.recordDeviceAnalyticsConsent({
          occasion: input.occasion,
          choice: deviceChoice,
        }),
      "protected-reservation"
    );
    yield* updateTags(invalidated);
    return Option.map(Option.fromNullishOr(result.withdrawnAt), (instant) =>
      Temporal.Instant.from(instant)
    );
  },
  asAnalyticsFailure
);

/**
 * The signed-in account's grant a device holding no consent cookie takes
 * without asking, if any.
 */
export const resolveDeviceSilentAnalyticsGrant = Effect.fnUntraced(function* (
  locale: Locale
) {
  const { transport, preview } = yield* legalBackend;
  if (transport === "local") {
    return yield* resolveSilentAnalyticsGrant().pipe(
      Effect.provide(analyticsLayer)
    );
  }
  const cookieHeader = yield* requestCookieHeader;
  const caller = yield* customerCaller(locale);
  const privacyNoticeVersions = yield* publishedPrivacyNoticeVersions;
  const { grantedAt } = yield* withWorkspaceRpcClient(
    caller,
    preview,
    (client) =>
      client.resolveSilentAnalyticsGrant({
        deviceHoldsConsentCookie: deviceHoldsConsentCookie(cookieHeader),
        privacyNoticeVersions,
      })
  );
  return Option.map(Option.fromNullishOr(grantedAt), (instant) =>
    Temporal.Instant.from(instant)
  );
}, asAnalyticsFailure);
