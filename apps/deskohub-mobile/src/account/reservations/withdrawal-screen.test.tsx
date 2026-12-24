import { afterAll, afterEach, expect, mock, test } from "bun:test";
import {
  type CustomerWithdrawalQuote,
  CustomerWithdrawalRefusedReason,
} from "@deskohub/workspace-customer-api";
import { RegistryContext } from "@effect/atom-react";
import { Effect, Layer } from "effect";
import { act, createElement, type ReactNode } from "react";
import { Clipboard } from "../../customer-api/device-capabilities";
import { makeFakeCustomerData } from "../../customer-api/testing/customer-data-test-registry";
import { FakeWorkspace } from "../../customer-api/testing/fake-workspace";
import { sampleOrderIds } from "../../customer-api/testing/sample-fixtures";
import { type AppLocale, appLocales } from "../../i18n/app-locale";
import { AppLocaleProvider } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { clientRoot } from "../../testing/client-root";
import { eventually } from "../../testing/eventually";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";

const reactNative = { ...(await import("react-native")) };
mock.module("expo-router", () => expoRouterStandIn());
mock.module("../../auth/auth-client", () => ({
  apiOrigin: "https://workspace.test",
}));
const copied: string[] = [];
mock.module("../../customer-api/device-capabilities-layer", () => ({
  deviceCapabilitiesLayer: Layer.succeed(Clipboard, {
    copy: (text: string) =>
      Effect.sync(() => {
        copied.push(text);
      }),
  }),
}));
const openURL = mock(async (_url: string) => undefined);
interface HostProps {
  readonly children?: ReactNode;
}
mock.module("react-native", () => ({
  ...reactNative,
  Linking: { ...reactNative.Linking, openURL },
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
  ScrollView: ({ children }: HostProps) => createElement("div", null, children),
  Text: ({
    children,
    role,
    onPress,
  }: HostProps & { readonly role?: string; readonly onPress?: () => void }) =>
    createElement("span", { role, onClick: onPress }, children),
  View: ({ children }: HostProps) => createElement("div", null, children),
}));
afterEach(() => {
  openURL.mockClear();
  copied.length = 0;
});
afterAll(() => {
  mock.module("react-native", () => reactNative);
});

const { ToastProvider } = await import("../../ui/toast");
const { WithdrawalScreen } = await import("./withdrawal-screen");
const { withdrawalEmailAddress } = await import("./withdrawal-email");
const { render, container } = clientRoot({ keepFetch: true });

const orderId = sampleOrderIds.fulfilled;
const paid = { value: 120_000, exponent: 2, currency: "CZK" } as const;
const quote: CustomerWithdrawalQuote = {
  contractId: orderId,
  contractLabel: "Meeting room, 20 Nov 2026",
  customerName: "Alex Example",
  receiptEmail: "",
  paidAmount: paid,
  refundAmount: paid,
  refundBasis: { kind: "full" },
  refundTermsKey: "full",
  periodEndsAt: "2026-11-22T09:00:00Z",
};

const shownText = () =>
  (container().textContent ?? "").replaceAll("\u200b", "");
/** The address of the withdrawal's email, which the copy shows as a link. */
const emailLink = () =>
  [...container().querySelectorAll<HTMLElement>("[role=link]")].find(
    (link) => link.textContent === withdrawalEmailAddress
  );
const showsEmailAddress = () => emailLink() !== undefined;
const button = (label: string) =>
  [...container().querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label
  );
const until = (check: () => boolean) =>
  act(async () => {
    await Effect.runPromise(eventually(check, shownText));
  });

/** Opens the withdrawal over a Workspace that `arrange` sets up. */
const withScreen = async (
  arrange: (workspace: FakeWorkspace) => void,
  inspect: (workspace: FakeWorkspace) => Promise<void> | void,
  locale: AppLocale = "en-US"
) => {
  const { registry, workspace } = makeFakeCustomerData("linked");
  workspace.withdrawal = quote;
  arrange(workspace);
  try {
    await render(
      <AppLocaleProvider key={crypto.randomUUID()} locale={locale}>
        <RegistryContext.Provider value={registry}>
          <ToastProvider>
            <WithdrawalScreen orderId={orderId} />
          </ToastProvider>
        </RegistryContext.Provider>
      </AppLocaleProvider>
    );
    await inspect(workspace);
  } finally {
    await render(null);
    registry.dispose();
  }
};

const deleteAccount = (workspace: FakeWorkspace) =>
  workspace.setAccount(FakeWorkspace.forKind("deletion-pending").data.account);

const refusals = CustomerWithdrawalRefusedReason.literals.filter(
  (reason) => reason !== "already_withdrawn"
);

test.each([...appLocales])(
  "says where to email a withdrawal whose details don't load, in %s",
  async (locale) => {
    await withScreen(
      (workspace) => {
        for (let read = 0; read < 5; read++)
          workspace.fail("getWithdrawalQuote", "service-unavailable");
      },
      async () => {
        await until(showsEmailAddress);
        expect(button(m.account_retry({}, { locale }))).toBeDefined();
      },
      locale
    );
  }
);

test.each([
  [
    "the session ended",
    (workspace: FakeWorkspace) =>
      workspace.fail("getWithdrawalQuote", "session-required"),
  ],
  ["the account is being deleted", deleteAccount],
] as const)(
  "says where to email a withdrawal, without a retry that can't help, when %s",
  async (_, arrange) => {
    await withScreen(arrange, async () => {
      await until(showsEmailAddress);
      expect(button(m.account_retry({}, { locale: "en-US" }))).toBeUndefined();
    });
  }
);

test.each(refusals)(
  "a withdrawal refused as %s is only refused online",
  async (reason) => {
    await withScreen(
      (workspace) => {
        workspace.withdrawal = reason;
      },
      async () => {
        await until(showsEmailAddress);
        expect(shownText()).toContain(
          m.withdrawalUnavailableTitle({}, { locale: "en-US" })
        );
      }
    );
  }
);

test("a withdrawal already received asks for no email", async () => {
  await withScreen(
    (workspace) => {
      workspace.withdrawal = "already_withdrawn";
    },
    async () => {
      const received = m.withdrawal_refused_already({}, { locale: "en-US" });
      await until(() => shownText().includes(received));
      expect(showsEmailAddress()).toBe(false);
    }
  );
});

test.each([
  [
    "too many requests",
    (workspace: FakeWorkspace) =>
      workspace.fail("withdrawFromReservation", "rate-limited"),
  ],
  [
    "an ended session",
    (workspace: FakeWorkspace) =>
      workspace.fail("withdrawFromReservation", "session-required"),
  ],
  ["an account being deleted", deleteAccount],
  [
    "a refusal",
    (workspace: FakeWorkspace) => {
      workspace.withdrawal = "period_ended";
    },
  ],
] as const)(
  "says where to email a withdrawal whose confirmation fails on %s",
  async (_, arrange) => {
    const confirm = m.withdrawalConfirmSubmit({}, { locale: "en-US" });
    await withScreen(
      () => undefined,
      async (workspace) => {
        await until(() => button(confirm) !== undefined);
        expect(showsEmailAddress()).toBe(false);
        arrange(workspace);
        act(() => button(confirm)?.click());
        await until(showsEmailAddress);
      }
    );
  }
);

test.each([
  ["a mail app", undefined, []],
  ["no mail app", new Error("No Activity found"), [withdrawalEmailAddress]],
] as const)(
  "pressing the address on a phone with %s gets the customer to it",
  async (_, refusal, copies) => {
    if (refusal) openURL.mockRejectedValueOnce(refusal);
    await withScreen(
      (workspace) => {
        workspace.withdrawal = "period_ended";
      },
      async () => {
        await until(showsEmailAddress);
        await act(async () => emailLink()?.click());
        const notice = m.reservations_access_address_copied(
          {},
          { locale: "en-US" }
        );
        await until(() => openURL.mock.calls.length === 1);
        if (refusal) await until(() => shownText().includes(notice));
        else expect(shownText()).not.toContain(notice);
        expect(openURL).toHaveBeenCalledWith(
          `mailto:${withdrawalEmailAddress}`
        );
        expect(copied).toEqual([...copies]);
      }
    );
  }
);
