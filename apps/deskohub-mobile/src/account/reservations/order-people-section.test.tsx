import { afterAll, expect, mock, test } from "bun:test";
import { RegistryContext } from "@effect/atom-react";
import { Effect } from "effect";
import { act, createElement, type ReactNode } from "react";
import { makeFakeCustomerData } from "../../customer-api/testing/customer-data-test-registry";
import { sampleOrderIds } from "../../customer-api/testing/sample-fixtures";
import { AppLocaleProvider } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { clientRoot } from "../../testing/client-root";
import { eventually, quietly } from "../../testing/eventually";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";

const reactNative = { ...(await import("react-native")) };
mock.module("expo-router", () => expoRouterStandIn());
mock.module("../../auth/auth-client", () => ({
  apiOrigin: "https://workspace.test",
}));
interface HostProps {
  readonly children?: ReactNode;
}
mock.module("react-native", () => ({
  ...reactNative,
  Animated: {
    ...reactNative.Animated,
    createAnimatedComponent: (component: unknown) => component,
  },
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
  Text: ({ children }: HostProps) => createElement("span", null, children),
  View: ({ children }: HostProps) => createElement("div", null, children),
}));
afterAll(() => {
  mock.module("react-native", () => reactNative);
});

const { ToastProvider } = await import("../../ui/toast");
const { OrderPeopleSection } = await import("./order-people-section");
const { render, container } = clientRoot({ keepFetch: true });

test.each(["stays", "disappears"] as const)(
  "an unconfirmed resend is told although the guest list %s",
  async (list) => {
    const { registry, workspace } = makeFakeCustomerData("linked");
    const order = workspace.data.orders.get(sampleOrderIds.officePeople)?.state;
    const invitee = order?.people?.invitees[0];
    if (order?.people === undefined || invitee === undefined)
      throw new Error("nobody is invited");
    const { people } = order;
    workspace.fail("resendInvitation", "service-unavailable");
    const options = { locale: "en-US" } as const;
    const draw = (shown: boolean) =>
      render(
        <AppLocaleProvider locale="en-US">
          <RegistryContext.Provider value={registry}>
            <ToastProvider>
              {shown && (
                <OrderPeopleSection
                  order={order}
                  people={people}
                  refreshing={false}
                  onTeamTableChanged={() => undefined}
                />
              )}
            </ToastProvider>
          </RegistryContext.Provider>
        </AppLocaleProvider>
      );
    try {
      await draw(true);
      const resend = [...container().querySelectorAll("button")].find(
        (button) =>
          button.textContent?.trim() ===
          m.reservations_people_resend({}, options)
      );
      if (!resend) throw new Error("no Resend button");
      act(() => resend.click());
      if (list === "disappears") await draw(false);

      // React shows an update once the act that caused it has ended.
      await act(async () => {
        await Effect.runPromise(
          eventually(() => workspace.calls.includes("getReservationStatus"))
        );
        await Effect.runPromise(quietly);
      });
      expect(container().textContent).toContain(
        m.reservations_people_resend_unknown({ email: invitee.email }, options)
      );
    } finally {
      registry.dispose();
    }
  }
);
