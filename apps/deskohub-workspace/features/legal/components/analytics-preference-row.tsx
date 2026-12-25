"use client";

import { getLegalDocumentPath } from "@deskohub/workspace-domain/features/legal/legal-document-path";
import Interpolate from "@doist/react-interpolate";
import { useRef, useState } from "react";
import { type Locale, m } from "@/features/i18n";
import { saveAccountAnalyticsPreference } from "@/features/legal/actions";
import type { AnalyticsPreferenceState } from "@/features/legal/analytics-preference";
import { expectAccountDecision } from "@/features/legal/device-account-decision";
import { GuardedLink } from "@/shared/components/guarded-link";
import { PreferenceRow } from "@/shared/components/ui/preference-row";
import { Switch } from "@/shared/components/ui/switch";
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
 * account's decision. While the preference can't be read there is no
 * switch, so it never reads as off.
 */
export function AnalyticsPreferenceRow({
  locale,
  state,
}: {
  readonly locale: Locale;
  readonly state: Exclude<AnalyticsPreferenceState, { status: "signed-out" }>;
}) {
  const serverGranted = state.status === "available" && state.granted;
  const [checked, setChecked] = useState(serverGranted);
  // The last value the server confirmed; refreshed props may lag behind it.
  const [confirmedGranted, setConfirmedGranted] = useState(serverGranted);
  const [previousServerGranted, setPreviousServerGranted] =
    useState(serverGranted);
  if (serverGranted !== previousServerGranted) {
    setPreviousServerGranted(serverGranted);
    setChecked(serverGranted);
    setConfirmedGranted(serverGranted);
  }
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const fail = () => {
    setChecked(confirmedGranted);
    setFeedback("error");
  };

  const { executeAsync, isExecuting } = useWorkspaceAction(
    saveAccountAnalyticsPreference,
    {
      onSuccess: ({ data, input }) => {
        // Null when the session ended meanwhile: nothing was recorded.
        if (!data) return fail();
        setConfirmedGranted(input.granted);
        setFeedback("saved");
      },
      onError: ({ error }) => {
        // A transport failure is handled once, by onTransportError.
        if (error.thrownError !== undefined) return;
        fail();
      },
      onTransportError: fail,
    }
  );

  const inFlight = useRef(false);
  const release = () => {
    inFlight.current = false;
  };

  const handleToggle = (nextChecked: boolean) => {
    if (isExecuting || inFlight.current || nextChecked === checked) return;
    inFlight.current = true;
    setFeedback(null);
    setChecked(nextChecked);
    // Applied from the answer itself, not from the hook's callback, which never
    // runs once the visitor left the page during the save.
    const applyToDevice = expectAccountDecision();
    void executeAsync({ granted: nextChecked })
      .then((result) => {
        if (!result?.data) return;
        applyToDevice({
          ...result.data,
          analytics: nextChecked,
          change: "preference",
        });
      })
      .then(release, release);
  };

  return (
    <PreferenceRow
      busy={isExecuting}
      control={
        state.status === "available" && (
          <Switch
            aria-describedby={descriptionId}
            aria-labelledby={titleId}
            checked={checked}
            className="shrink-0"
            disabled={isExecuting}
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
          {isExecuting && <p>{m.analyticsPreferenceSaving({}, { locale })}</p>}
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
