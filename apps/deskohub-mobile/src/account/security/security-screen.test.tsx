import { afterAll, expect, mock, test } from "bun:test";
import { RegistryContext } from "@effect/atom-react";
import { Effect, Layer, ManagedRuntime } from "effect";
import { act, createElement, type ReactNode } from "react";
import { PasskeyCeremonies } from "../../auth/passkey/passkey-ceremony";
import { PasskeyUnconfirmed } from "../../auth/passkey/passkey-failure";
import { makeFakeCustomerData } from "../../customer-api/testing/customer-data-test-registry";
import { AppLocaleProvider } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { clientRoot } from "../../testing/client-root";
import { eventually } from "../../testing/eventually";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";

const reactNative = { ...(await import("react-native")) };
interface HostProps {
  readonly children?: ReactNode;
}
const drawn = ({ children }: HostProps) => createElement("div", null, children);
mock.module("expo-router", () => expoRouterStandIn());
mock.module("../../auth/auth-client", () => ({
  apiOrigin: "https://workspace.test",
}));
mock.module("../../auth/reauthentication", () => ({
  useReauthentication: () => ({
    state: { status: "idle" },
    reauthenticate: async () => "cancelled",
  }),
}));
mock.module("../../auth/passkey/passkey-runtime", () => ({
  passkeyRuntime: ManagedRuntime.make(
    Layer.mock(PasskeyCeremonies, {
      addPasskey: () => Effect.fail(new PasskeyUnconfirmed({})),
    })
  ),
}));
mock.module("react-native", () => ({
  ...reactNative,
  Animated: {
    ...reactNative.Animated,
    createAnimatedComponent: (component: unknown) => component,
  },
  Modal: ({ children, visible }: HostProps & { readonly visible?: boolean }) =>
    visible ? drawn({ children }) : null,
  Pressable: ({
    children,
    disabled,
    onPress,
  }: HostProps & {
    readonly disabled?: boolean;
    readonly onPress?: () => void;
  }) =>
    createElement(
      "button",
      { type: "button", disabled, onClick: onPress },
      children
    ),
  ScrollView: drawn,
  Text: ({ children }: HostProps) => createElement("span", null, children),
  View: drawn,
}));
afterAll(() => {
  mock.module("react-native", () => reactNative);
});

const { ToastProvider } = await import("../../ui/toast");
const { SecurityScreen } = await import("./security-screen");
const { render, container } = clientRoot({ keepFetch: true });

test("a passkey that may have been saved is told on the screen", async () => {
  const { registry } = makeFakeCustomerData("linked");
  const options = { locale: "en-US" } as const;
  const shows = (text: string) =>
    act(async () => {
      await Effect.runPromise(
        eventually(() => container().textContent?.includes(text))
      );
    });
  try {
    await render(
      <AppLocaleProvider locale="en-US">
        <RegistryContext.Provider value={registry}>
          <ToastProvider>
            <SecurityScreen />
          </ToastProvider>
        </RegistryContext.Provider>
      </AppLocaleProvider>
    );
    const another = m.passkey_add_another({}, options);
    await shows(another);
    const unclear = m.passkey_add_unconfirmed({}, options);
    expect(container().textContent).not.toContain(unclear);

    const button = [...container().querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === another
    );
    await act(async () => button?.click());

    await shows(unclear);
  } finally {
    await render(null);
    registry.dispose();
  }
});
