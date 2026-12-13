import { Stack } from "expo-router";
import type { ComponentProps } from "react";
import type { OnboardingRoutes } from "../../../src/account/account-ports";
import { completeProfileAtom } from "../../../src/account/profile/profile-save";
import { useSettledResultReset } from "../../../src/customer-api/settled-result-reset";
import { useAppLocale } from "../../../src/i18n/locale-context";
import { m } from "../../../src/i18n/messages";
import {
  renderClosingStackHeader,
  stackScreenOptions,
} from "../../../src/navigation/navigation";
import { useUpdateOfferHost } from "../../../src/updates/update-offer";

/**
 * Completing the profile, above the tabs so it opens over the tab the
 * customer is on and the tab bar is hidden: About you (closes onboarding),
 * Billing details (back to About you), and the finish, which replaces the
 * steps and has no app bar.
 */
export default function OnboardingLayout() {
  const locale = useAppLocale();
  // The whole flow is critical: its screens show the quiet update card, and
  // the banner stays away even while one loads or fails.
  useUpdateOfferHost();
  // The steps share one submit; it is forgotten once onboarding closes.
  useSettledResultReset(completeProfileAtom);
  const title = m.account_section_complete({}, { locale });
  const screens = {
    index: { title, header: renderClosingStackHeader },
    billing: { title },
    done: { headerShown: false },
  } satisfies Record<
    keyof OnboardingRoutes,
    ComponentProps<typeof Stack.Screen>["options"]
  >;
  return (
    <Stack screenOptions={stackScreenOptions(locale)}>
      {Object.entries(screens).map(([name, options]) => (
        <Stack.Screen key={name} name={name} options={options} />
      ))}
    </Stack>
  );
}
