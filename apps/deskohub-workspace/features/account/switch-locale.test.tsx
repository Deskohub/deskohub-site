import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test";
import assert from "node:assert/strict";
import { testEmailAddress } from "@deskohub/test-email";
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
} from "@testing-library/react";
import type { LocalePreferenceSaving } from "@/features/account/switch-locale";
import { type Locale, m } from "@/features/i18n";
import { languageNames } from "@/features/i18n/language-labels";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

const switchLocale = mock(
  async (_locale: Locale, _localePreference: LocalePreferenceSaving) =>
    undefined
);
const updateLocalePreference = mock(async () => ({}));

mock.module("@/features/account/switch-locale", () => ({ switchLocale }));
mock.module("@/features/account/actions", () => ({ updateLocalePreference }));
const nextNavigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...nextNavigation,
  usePathname: () => "/en-US/account/profile",
  useSearchParams: () => new URLSearchParams("ref=menu"),
}));

beforeAll(() => {
  registerWorkspaceComponentTestEnv();
});

afterEach(() => {
  cleanup();
  switchLocale.mockClear();
  updateLocalePreference.mockClear();
});

afterAll(async () => {
  await unregisterWorkspaceComponentTestEnv();
});

test("the header switcher and the profile language control switch through the same client path", async () => {
  const { LanguageMenu } = await import(
    "@/features/site-chrome/locale-switcher"
  );
  const { ProfileScreen } = await import(
    "@/features/account/components/profile/profile-screen"
  );
  // The header receives the same Server Action from its server config.
  const headerPreference = {
    signedIn: Promise.resolve(true),
    save: updateLocalePreference,
  };
  const view = render(
    <>
      <LanguageMenu
        locale="en-US"
        triggerLabel="Language menu"
        tone="inverse"
        localePreference={headerPreference}
      />
      <ProfileScreen
        email={testEmailAddress("ada")}
        firstName="Ada"
        lastName={null}
        locale="en-US"
      >
        {null}
      </ProfileScreen>
    </>
  );
  await act(() => headerPreference.signedIn);

  // Radix opens the menu on a primary-button pointerdown on its trigger.
  await act(async () => {
    fireEvent.pointerDown(view.getByRole("button", { name: "Language menu" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
  });
  fireEvent.click(
    within(await view.findByRole("menu")).getByRole("menuitem", {
      name: languageNames["cs-CZ"],
    })
  );

  await act(async () => {
    fireEvent.keyDown(
      view.getByRole("combobox", {
        name: m.accountProfileScreenLanguageLabel({}, { locale: "en-US" }),
      }),
      { key: "Enter" }
    );
  });
  const option = await view.findByRole("option", {
    name: m.accountProfileScreenLanguageOptionCs({}, { locale: "en-US" }),
  });
  await act(async () => {
    option.focus();
  });
  await act(async () => {
    fireEvent.keyDown(option, { key: "Enter" });
  });

  expect(switchLocale.mock.calls.map(([locale]) => locale)).toEqual([
    "cs-CZ",
    "cs-CZ",
  ]);
  const [headerCall, profileCall] = switchLocale.mock.calls;
  assert(headerCall && profileCall, "Expected both language controls to save");
  const [, header] = headerCall;
  const [, profile] = profileCall;
  expect(header).toBe(headerPreference);
  // Both switches save through the one Server Action, and the profile's
  // customer is always signed in.
  expect(profile.save).toBe(updateLocalePreference);
  expect(await profile.signedIn).toBe(true);
  // Neither caller saves on its own; the shared path owns the save.
  expect(updateLocalePreference).not.toHaveBeenCalled();
});
