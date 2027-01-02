"use client";

import { getLegalDocumentPath } from "@deskohub/workspace-domain/features/legal/legal-document-path";
import Interpolate from "@doist/react-interpolate";
import { useRef, useState } from "react";
import { verifiedAccount } from "@/features/account/verified-account";
import { type Locale, m } from "@/features/i18n";
import {
  readSignedInAccountAnalyticsPreference,
  saveAccountAnalyticsPreference,
} from "@/features/legal/actions";
import type { AnalyticsPreferenceState } from "@/features/legal/analytics-preference";
import { expectAccountDecision } from "@/features/legal/device-account-decision";
import { GuardedLink } from "@/shared/components/guarded-link";
import { PreferenceRow } from "@/shared/components/ui/preference-row";
import { Switch } from "@/shared/components/ui/switch";
import { toConsentCookieTimestamp } from "@/shared/utils/consent-cookie";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";

const switchId = "account-analytics-preference";
const titleId = `${switchId}-title`;
const descriptionId = `${switchId}-description`;

type Feedback = "saved" | "error";

/**
 * The signed-in account's analytics preference, which applies to every
 * device the account signs in on. The switch is optimistic: it moves on
 * toggle and returns to the last saved value when the save fails. A saved
 * choice is applied to this device's consent cookie at once, dated at the
 * account's decision. A save without a clear answer is settled by the
 * preference the account then holds. While the preference can't be read there
 * is no switch, so it never reads as off.
 */
export function AnalyticsPreferenceRow({
  locale,
  state,
}: {
  readonly locale: Locale;
  readonly state: Exclude<AnalyticsPreferenceState, { status: "signed-out" }>;
}) {
  const serverGranted = state.status === "available" && state.granted;
  // The last value the server confirmed; refreshed props may lag behind it.
  const [confirmedGranted, setConfirmedGranted] = useState(serverGranted);
  const [previousServerGranted, setPreviousServerGranted] =
    useState(serverGranted);
  if (serverGranted !== previousServerGranted) {
    setPreviousServerGranted(serverGranted);
    setConfirmedGranted(serverGranted);
  }
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  // The value being saved, shown until the save settles.
  const [requested, setRequested] = useState<boolean>();
  const isSaving = requested !== undefined;
  const checked = requested ?? confirmedGranted;

  const save = useWorkspaceAction(saveAccountAnalyticsPreference, {});
  const read = useWorkspaceAction(readSignedInAccountAnalyticsPreference, {});

  /**
   * Saves the preference and applies it to this device; false when the
   * account doesn't hold it. Works from the answers themselves, not from the
   * hooks' callbacks, which never run once the visitor left the page during
   * the save.
   */
  const savePreference = async (granted: boolean): Promise<boolean> => {
    const applyToDevice = expectAccountDecision();
    const sentBy = verifiedAccount();
    const sentAt = toConsentCookieTimestamp(Temporal.Now.instant());

    const saved = await save.executeAsync({ granted }).catch(() => undefined);
    // Null when the session ended meanwhile: nothing was recorded.
    if (saved?.data === null) return false;
    if (saved?.data) {
      applyToDevice({
        ...saved.data,
        analytics: granted,
        change: "preference",
      });
      return true;
    }

    // The save may have been recorded although its answer was lost.
    const held = await read.executeAsync({}).catch(() => undefined);
    if (held?.data?.granted !== granted) return false;
    const { accountId } = held.data;
    // Another account's preference says nothing about this save.
    if (sentBy !== undefined && sentBy !== accountId) return false;
    // A grant reaches the device only for the account known to have asked.
    if (!granted || sentBy !== undefined) {
      applyToDevice({
        accountId,
        analytics: granted,
        // The read has no date; the account decided no earlier than this.
        decidedAt: sentAt,
        change: "preference",
      });
    }
    return true;
  };

  const inFlight = useRef(false);

  const handleToggle = (nextChecked: boolean) => {
    if (inFlight.current || nextChecked === checked) return;
    inFlight.current = true;
    setFeedback(null);
    setRequested(nextChecked);
    void savePreference(nextChecked)
      .catch(() => false)
      .then((saved) => {
        inFlight.current = false;
        if (saved) setConfirmedGranted(nextChecked);
        setFeedback(saved ? "saved" : "error");
        setRequested(undefined);
      });
  };

  return (
    <PreferenceRow
      busy={isSaving}
      control={
        state.status === "available" && (
          <Switch
            aria-describedby={descriptionId}
            aria-labelledby={titleId}
            checked={checked}
            className="shrink-0"
            disabled={isSaving}
            id={switchId}
            onCheckedChange={handleToggle}
          />
        )
      }
      data-analytics-preference={state.status}
      description={
        <Interpolate
          string={m.analyticsPreferenceDescription({}, { locale })}
          mapping={{
            privacy: (label) => (
              <GuardedLink
                className="text-burned-orange underline decoration-burned-orange/40 underline-offset-4 hover:text-burned-orange-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-burned-orange focus-visible:ring-offset-2"
                href={getLegalDocumentPath(locale, "privacy-policy")}
                prefetch={false}
              >
                {label}
              </GuardedLink>
            ),
          }}
        />
      }
      descriptionId={descriptionId}
      headingAs="h3"
      title={m.analyticsPreferenceTitle({}, { locale })}
      titleId={titleId}
    >
      <div className="text-sm">
        <div aria-live="polite" role="status">
          {state.status === "unavailable" && (
            <p>{m.analyticsPreferenceUnavailable({}, { locale })}</p>
          )}
          {isSaving && <p>{m.analyticsPreferenceSaving({}, { locale })}</p>}
          {feedback === "saved" && (
            <p className="text-admin-success">
              {m.analyticsPreferenceSaved({}, { locale })}
            </p>
          )}
        </div>
        <div role="alert">
          {feedback === "error" && (
            <p className="text-admin-danger">
              {m.analyticsPreferenceSaveError({}, { locale })}
            </p>
          )}
        </div>
      </div>
    </PreferenceRow>
  );
}
