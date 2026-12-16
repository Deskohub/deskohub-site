import { Context, Effect } from "effect";
import type { Atom } from "effect/reactivity";
import { CustomerAccountScope } from "../customer-api/customer-api.service";
import {
  type AccountConsentCheck,
  accountConsentCheckEnabled,
  CurrentAccountConsentCheck,
} from "./account-consent-check";
import {
  type AnalyticsConsent,
  analyticsConsentStatusOf,
} from "./analytics-consent";
import type { AnalyticsGate } from "./analytics-gate";
import { appAnalyticsGate } from "./app-analytics-gate";
import { readConsentCookie } from "./consent-cookie";
import { hasValidNativeAnalyticsGrant } from "./consent-record";
import { DeviceAnalyticsConsent } from "./use-analytics-consent";

/**
 * The account's local analytics consent state as seen by release-gated reads:
 * `held` while storage loads, a carried answer applies, or the native account
 * consent check is pending/rechecking; otherwise settled as `granted` or
 * `not-granted`.
 */
export type AccountConsentReleaseState = "held" | "granted" | "not-granted";

export interface AccountConsentReleaseSource {
  readonly read: (accountId: string) => AccountConsentReleaseState;
  readonly subscribe: (listener: () => void) => () => void;
}

/**
 * Native source for release-gated reads: combines device consent with the
 * signed-in account's consent check so reads stay quiet while a hold or
 * foreground recheck is in flight and refresh only when the settled state
 * diverges from what was active when the read started.
 */
export const nativeAccountConsentReleaseSource = (
  consent: Pick<AnalyticsConsent, "status" | "current" | "subscribe">,
  check: Pick<AccountConsentCheck, "account" | "holds" | "subscribe">
): AccountConsentReleaseSource => ({
  read: (accountId) => {
    if (accountId === "") return "not-granted";
    if (consent.status() === "loading" || check.holds(accountId)) {
      return "held";
    }
    return consent.status() === "granted" &&
      hasValidNativeAnalyticsGrant(consent.current()) &&
      check.account() === accountId
      ? "granted"
      : "not-granted";
  },
  subscribe: (listener) => {
    const stopConsent = consent.subscribe(() => listener());
    const stopCheck = check.subscribe(listener);
    return () => {
      stopConsent();
      stopCheck();
    };
  },
});

/**
 * Web/PWA source for release-gated reads: follows the page's analytics gate
 * (and, when supplied, the live consent cookie under `consentBannerRevision`).
 */
export const webAccountConsentReleaseSource = (
  gate: Pick<AnalyticsGate, "status" | "subscribe">,
  readCookie?: () => string | undefined
): AccountConsentReleaseSource => ({
  read: (accountId) => {
    if (accountId === "") return "not-granted";
    const status = gate.status();
    if (status === "loading") return "held";
    if (status !== "granted") return "not-granted";
    if (readCookie !== undefined) {
      const cookie = readCookie();
      if (
        cookie === undefined ||
        analyticsConsentStatusOf(readConsentCookie(cookie)) !== "granted"
      ) {
        return "not-granted";
      }
    }
    return "granted";
  },
  subscribe: (listener) => gate.subscribe(listener),
});

/**
 * Optional override for how release-gated reads observe settled analytics
 * consent. Defaults to native consent + account check on native platforms and
 * the page's analytics gate + live cookie on web.
 */
export const AccountConsentReleaseSourceOverride = Context.Reference<
  AccountConsentReleaseSource | undefined
>("deskohub-mobile/AccountConsentReleaseSourceOverride", {
  defaultValue: () => undefined,
});

const resolveConsentReleaseSource = Effect.Do.pipe(
  Effect.bind("override", () => AccountConsentReleaseSourceOverride),
  Effect.bind("consent", () => DeviceAnalyticsConsent),
  Effect.bind("check", () => CurrentAccountConsentCheck),
  Effect.map(({ override, consent, check }): AccountConsentReleaseSource => {
    if (override !== undefined) return override;
    if (accountConsentCheckEnabled) {
      return nativeAccountConsentReleaseSource(consent, check);
    }
    return webAccountConsentReleaseSource(appAnalyticsGate(), () =>
      typeof document === "undefined" ? undefined : document.cookie
    );
  })
);

/**
 * Refreshes a release-gated read atom once when the signed-in account's
 * settled local analytics consent diverges from what was active when the read
 * started (e.g. cold-launch hold settling to granted, silent grant, prompt
 * choice, or revocation). Ignores in-progress holds and unchanged foreground
 * rechecks, avoiding request loops and redundant reloads.
 */
export const refreshOnAccountConsentChange =
  (get: Atom.AtomContext) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.Do.pipe(
      Effect.bind("scope", () => Effect.service(CustomerAccountScope)),
      Effect.bind("consentSource", () => resolveConsentReleaseSource),
      Effect.tap(({ scope, consentSource }) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const sentConsented =
              consentSource.read(scope.accountId) === "granted";
            let refreshed = false;
            const stop = consentSource.subscribe(() => {
              if (refreshed) return;
              const next = consentSource.read(scope.accountId);
              if (next === "held") return;
              if ((next === "granted") === sentConsented) return;
              refreshed = true;
              stop();
              get.refreshSelf();
            });
            return stop;
          }),
          (stop) => Effect.sync(stop)
        )
      ),
      Effect.andThen(effect)
    );
