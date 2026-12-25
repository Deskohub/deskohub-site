import { createRoot } from "react-dom/client";

import { ConsentBanner } from "@/features/cookie-consent/components/consent-banner";
import { CookieSettings } from "@/features/cookie-consent/components/cookie-settings-page";
import { AccountAnalyticsConsentMirror } from "./account-analytics-consent-mirror";
import { AnalyticsPreferenceRow } from "./analytics-preference-row";

const mountPoint = document.getElementById("root");
if (!mountPoint) throw new Error("The preference harness root is missing.");

const granted = new URLSearchParams(location.search).has("granted");

createRoot(mountPoint).render(
  <main>
    <CookieSettings locale="en-US" />
    <AnalyticsPreferenceRow
      locale="en-US"
      state={{ status: "available", granted }}
    />
    <AccountAnalyticsConsentMirror />
    <ConsentBanner locale="en-US" revision={7} />
  </main>
);
