import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { RegistryProvider } from "@effect/atom-react";
import { Cause } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { renderToStaticMarkup } from "react-dom/server";
import { CustomerChangeUnknown } from "../../../customer-api/customer-request";
import { AppLocaleProvider } from "../../../i18n/locale-context";
import { m } from "../../../i18n/messages";
import { expoRouterStandIn } from "../../../testing/expo-router-stand-in";
import { avatarActionAtom } from "./avatar-action";

const reactNative = { ...(await import("react-native")) };
mock.module("expo-router", () => expoRouterStandIn());
mock.module("react-native", () => ({
  ...reactNative,
  Animated: {
    ...reactNative.Animated,
    createAnimatedComponent: (component: unknown) => component,
  },
}));
afterAll(() => {
  mock.module("react-native", () => reactNative);
});
const { ToastProvider } = await import("../../../ui/toast");
const { AvatarSection } = await import("./avatar-section");

test("an unclear change is told although photos were withheld meanwhile", () => {
  // React DOM warns about the React Native host names it renders.
  const quiet = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const markup = renderToStaticMarkup(
      <AppLocaleProvider locale="cs-CZ">
        <RegistryProvider
          initialValues={[
            Atom.initialValue(
              avatarActionAtom,
              AsyncResult.failure(Cause.fail(new CustomerChangeUnknown({})))
            ),
          ]}
        >
          <ToastProvider>
            <AvatarSection avatar={{ kind: "hidden" }} initials="SB" />
          </ToastProvider>
        </RegistryProvider>
      </AppLocaleProvider>
    );
    expect(markup).toContain(m.account_save_unknown({}, { locale: "cs-CZ" }));
  } finally {
    quiet.mockRestore();
  }
});
