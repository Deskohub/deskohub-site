import "server-only";

import { Effect } from "effect";
import type { Locale } from "@/features/i18n";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import type { AnalyticsPreferenceState } from "./analytics-preference";
import { readAccountAnalyticsPreference } from "./backend/legal-transport.server";

/** The signed-in account's analytics preference for account preferences. */
export const getAnalyticsPreference = (
  locale: Locale
): Promise<AnalyticsPreferenceState> =>
  readAccountAnalyticsPreference(locale).pipe(
    // The page shows the choice only, so the account never reaches the browser.
    Effect.map(
      (preference): AnalyticsPreferenceState =>
        preference.status === "available"
          ? { status: "available", granted: preference.granted }
          : preference
    ),
    Effect.catch((error) =>
      Effect.logWarning("Analytics preference is unavailable").pipe(
        Effect.annotateLogs({ failure: error._tag }),
        Effect.as<AnalyticsPreferenceState>({ status: "unavailable" })
      )
    ),
    Effect.annotateLogs({ locale }),
    runWorkspaceEffect("legal.analytics-consent.read-preference", {
      boundary: "page",
    })
  );
