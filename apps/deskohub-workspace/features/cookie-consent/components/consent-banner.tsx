"use client";

import { useEffect, useEffectEvent, useLayoutEffect, useState } from "react";
import * as CookieConsent from "vanilla-cookieconsent";
import "vanilla-cookieconsent/dist/cookieconsent.css";
import {
  getAnalyticsAccountIdentity,
  subscribeAnalyticsAccountIdentity,
} from "@/features/account/analytics-identity";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { type Locale, m } from "@/features/i18n";
import { resolveSilentAnalyticsGrantForDevice } from "@/features/legal/actions";
import type { ConsentCategory } from "@/shared/utils/consent-cookie";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import { createConsentConfig } from "../config/consent-config";
import {
  type GoogleConsentUpdateOptions,
  setGoogleConsentDefaults,
  updateGoogleConsentMode,
} from "../utils/google-consent-mode";
import {
  announceVisitorConsentChange,
  bindVisitorConsentRevision,
  onVisitorConsentSaved,
  visitorConsent,
} from "../visitor-consent";

type ConsentBannerProps = {
  locale: Locale;
  /**
   * The banner revision of the current privacy notice and cookie policy. A
   * choice saved under another revision counts as none.
   */
  revision: number;
};

/**
 * Runs the vanilla-cookieconsent banner and preferences modal, and applies
 * each saved consent to Google consent mode before announcing it. A device
 * without a choice under the current revision sees the banner once its
 * session is known, unless the signed-in account's current decision is a
 * grant for the current privacy notice: the device then accepts analytics
 * only, without the banner (a silent grant).
 *
 * The banner takes focus as it appears, unless that would interrupt the
 * visitor (`isVisitorBusy`); a status region then announces it instead.
 */
export function ConsentBanner({ locale, revision }: ConsentBannerProps) {
  // Layout effects run before every passive effect, where consent is read.
  useLayoutEffect(() => bindVisitorConsentRevision(revision), [revision]);

  const [announced, setAnnounced] = useState(false);
  const silentGrant = useWorkspaceAction(
    resolveSilentAnalyticsGrantForDevice,
    {}
  );
  const askForAccountGrant = useEffectEvent(() =>
    silentGrant.executeAsync({}).then(
      (result) => result?.data ?? null,
      () => null
    )
  );

  useEffect(() => {
    setGoogleConsentDefaults();
    const stopApplyingSavedConsent = onVisitorConsentSaved(applyConsent);
    let stopPrompting: (() => void) | undefined;
    let active = true;

    // The vendor runs once per page; a page served with a new revision, as
    // after a deployment, starts it again so it saves under that revision.
    if (vendorRevision !== undefined && vendorRevision !== revision) {
      CookieConsent.reset();
    }
    vendorRevision = revision;
    vendorRuns = Promise.all([
      vendorRuns,
      CookieConsent.run({
        ...createConsentConfig(locale, revision),
        onFirstConsent: () => applyConsent({ announceToTagManager: true }),
        onConsent: () => applyConsent({ announceToTagManager: false }),
        onChange: () => applyConsent({ announceToTagManager: true }),
      }),
    ]);
    void vendorRuns.then(() => {
      if (active && vendorRendered()) {
        stopPrompting = promptForConsentChoice({
          askForAccountGrant,
          onFocusWithheld: () => setAnnounced(true),
        });
      }
    });

    applyConsent({ announceToTagManager: false });

    // Another tab's change, or one found on focus, reaches Google consent
    // mode here too, so a withdrawal elsewhere stops this tab's tags. This
    // neither re-announces nor queues consent_update.
    const stopFollowingConsent = visitorConsent.subscribe(() => {
      if (visitorConsent.hasChoice()) setAnnounced(false);
      const accepted = visitorConsent.acceptedCategories();
      if (appliedCategories === accepted.join(",")) return;
      applyGoogleConsent(accepted, { announceToTagManager: false });
    });

    return () => {
      active = false;
      stopPrompting?.();
      stopFollowingConsent();
      stopApplyingSavedConsent();
    };
  }, [locale, revision]);

  // The explicit aria-live keeps the region exposed while a modal dialog hides
  // the rest of the page.
  return (
    <p aria-live="polite" className="sr-only" role="status">
      {announced &&
        `${m.cookieConsentConsentModalTitle({}, { locale })} ${m.cookieConsentConsentModalDescription({}, { locale })}`}
    </p>
  );
}

// The vendor's run is asynchronous, and a run while it already runs (a
// re-run effect) returns at once, so prompting waits for every earlier run.
let vendorRuns: Promise<unknown> = Promise.resolve();
// The revision the vendor last ran with.
let vendorRevision: number | undefined;

// The accepted set Google consent mode last received in this tab.
let appliedCategories: string | undefined;

// One cookie read feeds both the update and the record of what was sent, so
// another tab's write in between cannot desynchronize them.
function applyGoogleConsent(
  accepted: readonly ConsentCategory[],
  options: GoogleConsentUpdateOptions
) {
  updateGoogleConsentMode(accepted, options);
  appliedCategories = accepted.join(",");
}

// The tag manager's consent_update is queued, so the app event always fires
// first.
function applyConsent(options: GoogleConsentUpdateOptions) {
  applyGoogleConsent(visitorConsent.acceptedCategories(), options);
  announceVisitorConsentChange();
}

/**
 * Whether the vendor rendered its banner root, `#cc-main`. With its default
 * `hideFromBots`, it stops before rendering for crawlers and automated
 * browsers (`navigator.webdriver`), which are then never prompted.
 */
const vendorRendered = () => document.getElementById("cc-main") !== null;

const openPopUp =
  ':is([role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"])[data-state="open"]';
// A pop-up's trigger counts too: its pop-up may still be loading, as the
// booking calendar's does, and losing focus cancels it.
const controlInUse =
  'input, textarea, select, [contenteditable="true"], [aria-haspopup]';

/**
 * Whether taking focus now would interrupt the visitor: it would close an
 * open pop-up or stop their typing.
 */
const isVisitorBusy = () =>
  document.querySelector(openPopUp) !== null ||
  document.activeElement?.matches(controlInUse) === true;

/**
 * Shows the banner. The vendor always focuses it, twice and only after a
 * delay, and has no option against it, so each attempt is checked as it comes.
 */
function showBanner(onFocusWithheld: () => void) {
  CookieConsent.show(true);
  const banner = document.querySelector("#cc-main .cm");
  const focusTarget = banner?.querySelector<HTMLElement>(
    ':scope > [tabindex="-1"]'
  );
  if (!(banner && focusTarget)) return;

  focusTarget.focus = (options) => {
    if (!isVisitorBusy()) {
      HTMLElement.prototype.focus.call(focusTarget, options);
      return;
    }
    // The page stays usable beside the banner. Without focus in it,
    // aria-modal would make VoiceOver skip what the visitor is using.
    banner.removeAttribute("aria-modal");
    onFocusWithheld();
  };
}

/**
 * Hides the banner without the visitor's answer. The vendor moves focus back
 * to where it was when the banner appeared, which is right only while focus
 * is in the banner. It does so synchronously, so focus calls are ignored for
 * that moment.
 */
function hideUnansweredBanner() {
  if (document.getElementById("cc-main")?.contains(document.activeElement)) {
    CookieConsent.hide();
    return;
  }
  const { focus } = HTMLElement.prototype;
  HTMLElement.prototype.focus = () => undefined;
  try {
    CookieConsent.hide();
  } finally {
    HTMLElement.prototype.focus = focus;
  }
}

// How long a device without a consent cookie waits for its session and the
// account's answer before the banner opens anyway.
const choiceWaitMs = 5000;

/**
 * Shows the banner while the device has no choice under the current
 * revision. A device holding a consent cookie from an earlier revision sees
 * it at once. A device without any consent cookie waits until its session is
 * known: for each signed-in account the session verifies, the server says
 * whether the account's grant applies (a silent grant); if it does, the
 * device accepts analytics only and the banner stays closed (or closes),
 * else it opens. A device still undecided after `choiceWaitMs`, its session
 * unknown or the answer late, sees it then; a grant arriving later still
 * applies and closes it.
 * Stops once the device holds a choice.
 */
function promptForConsentChoice({
  askForAccountGrant,
  onFocusWithheld,
}: {
  readonly askForAccountGrant: () => Promise<string | null>;
  /** The banner appeared without taking focus, so it needs announcing. */
  readonly onFocusWithheld: () => void;
}): () => void {
  let stopped = false;
  let shown = false;
  let askedAccount: CustomerAccountId | undefined;
  // The server's answer for an account, kept so the session can briefly
  // leave the account (a refetch) and return to it.
  let answer:
    | {
        readonly accountId: CustomerAccountId;
        readonly grantedAt: string | null;
      }
    | undefined;

  const show = () => {
    if (shown) return;
    shown = true;
    showBanner(onFocusWithheld);
  };

  const settle = () => {
    if (stopped || visitorConsent.hasChoice()) return;
    // A cookie from an earlier revision, here at the start or saved by
    // another tab meanwhile, is asked again, never silently granted.
    if (visitorConsent.saveMark() !== "") return show();

    const identity = getAnalyticsAccountIdentity();
    if (identity.status === "pending") return;
    if (identity.status !== "authenticated") return show();

    if (answer?.accountId === identity.accountId) {
      if (answer.grantedAt === null) return show();
      if (shown) hideUnansweredBanner();
      visitorConsent.applyAccountDecision({
        analytics: true,
        decidedAt: answer.grantedAt,
        change: "account",
      });
      return;
    }
    if (askedAccount === identity.accountId) return;

    const { accountId } = identity;
    askedAccount = accountId;
    void askForAccountGrant().then((grantedAt) => {
      answer = { accountId, grantedAt };
      settle();
    });
  };

  const choiceWait = setTimeout(() => {
    if (!stopped && !visitorConsent.hasChoice()) show();
  }, choiceWaitMs);
  const stopFollowingIdentity = subscribeAnalyticsAccountIdentity(settle);
  settle();
  return () => {
    stopped = true;
    clearTimeout(choiceWait);
    stopFollowingIdentity();
  };
}
