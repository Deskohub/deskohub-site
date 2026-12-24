import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import type {
  CustomerReservationOrderId,
  CustomerWithdrawalQuote,
} from "@deskohub/workspace-customer-api";
import { RegistryContext } from "@effect/atom-react";
import { Effect, Layer } from "effect";
import type { AtomRegistry } from "effect/reactivity";
import {
  act,
  Children,
  createElement,
  Fragment,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useEffect,
  useSyncExternalStore,
} from "react";
import type { AuthSessionState } from "../../auth/auth-session-state";
import { orderStatusHref } from "../../booking/booking-routes";
import { makeFakeCustomerData } from "../../customer-api/testing/customer-data-test-registry";
import type { FakeWorkspace } from "../../customer-api/testing/fake-workspace";
import { sampleOrderIds } from "../../customer-api/testing/sample-fixtures";
import { m } from "../../i18n/messages";
import { clientRoot } from "../../testing/client-root";
import { eventually } from "../../testing/eventually";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";

interface HostProps {
  readonly children?: ReactNode;
}
const Through = ({ children }: HostProps) => children;
const Nothing = () => null;

// The router: one history, whose last entry is on screen.
let history: string[] = [];
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const notify = () => {
  for (const listener of listeners) listener();
};
const go = (next: string[]) => {
  history = next;
  notify();
};
const router = {
  replace: (href: string) => go([...history.slice(0, -1), href]),
  back: () => go(history.slice(0, -1)),
  canGoBack: () => history.length > 1,
};
function Redirect({ href }: { readonly href: string }) {
  useEffect(() => router.replace(href), [href]);
  return null;
}
const hardwareBack = new Set<() => boolean>();

let registry: AtomRegistry.AtomRegistry;
const orderId: CustomerReservationOrderId = sampleOrderIds.fulfilled;
const withdrawalPath = `/reservations/${orderId}/withdraw`;

const Protected = Through;
/** Shows the screen of the last history entry, redirecting off closed guards. */
function Stack({ children }: HostProps) {
  const path = useSyncExternalStore(subscribe, () => history).at(-1) ?? "/";
  const root = ["/sign-in", "/withdrawal-by-email"].includes(path)
    ? path.slice(1)
    : "(account)";
  const screens = (nodes: ReactNode, redirect?: string): ReactNode =>
    Children.toArray(nodes).map((node) => {
      if (!isValidElement(node)) return null;
      const element = node as ReactElement<
        HostProps & { guard: boolean; redirectTo?: string; name: string }
      >;
      const { props } = element;
      if (element.type === Protected)
        return screens(
          props.children,
          props.guard ? undefined : (props.redirectTo ?? "/sign-in")
        );
      if (props.name !== root) return null;
      return redirect === undefined ? (
        <Fragment key={root}>{routes[root]?.(path)}</Fragment>
      ) : (
        <Redirect key="guard" href={redirect} />
      );
    });
  return screens(children);
}

const reactNative = { ...(await import("react-native")) };
mock.module("expo-router", () => ({
  ...expoRouterStandIn({ useRouter: () => router }),
  DefaultTheme: { colors: {} },
  ThemeProvider: Through,
  SplashScreen: { preventAutoHideAsync: async () => undefined },
  Redirect,
  Stack: Object.assign(Stack, { Protected, Screen: Nothing }),
  router,
  useNavigation: () => ({ canGoBack: router.canGoBack }),
}));
const openURL = mock(async (_url: string) => undefined);
mock.module("react-native", () => ({
  ...reactNative,
  Linking: { ...reactNative.Linking, openURL },
  BackHandler: {
    addEventListener: (_: string, listener: () => boolean) => {
      hardwareBack.add(listener);
      return { remove: () => hardwareBack.delete(listener) };
    },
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
  ScrollView: ({ children }: HostProps) => createElement("div", null, children),
  Text: ({
    children,
    role,
    onPress,
  }: HostProps & { readonly role?: string; readonly onPress?: () => void }) =>
    createElement("span", { role, onClick: onPress }, children),
  View: ({ children }: HostProps) => createElement("div", null, children),
}));
mock.module("../../auth/auth-client", () => ({
  apiOrigin: "https://workspace.test",
}));

let session: AuthSessionState;
mock.module("../../auth/use-auth-session", () => ({
  useAuthSession: () => useSyncExternalStore(subscribe, () => session),
}));
mock.module("../../auth/bot-protection", () => ({
  initializeBotProtection: () => undefined,
}));
mock.module("../../auth/signed-in-toast", () => ({ SignedInToast: Nothing }));
mock.module("../../analytics/analytics-root", () => ({
  AnalyticsRoot: Through,
}));
mock.module("../../customer-api/customer-data-exit", () => ({
  CustomerDataExitCleanup: Through,
}));
mock.module("../../customer-api/device-capabilities-layer", () => ({
  deviceCapabilitiesLayer: Layer.empty,
}));
mock.module("../../i18n/launch-locale", () => ({
  readLaunchLocale: () => "en-US",
}));
mock.module("../../i18n/use-session-locale", () => ({
  useSessionLocale: () => ({
    locale:
      session.status === "signed-in" ? (session.locale ?? "en-US") : "en-US",
    choose: () => undefined,
  }),
}));
mock.module("../../ui/brand-font", () => ({ useBrandFontReady: () => true }));
mock.module("../../updates/launch-host", () => ({ LaunchHost: Through }));
mock.module("../../updates/update-banner", () => ({ UpdateBanner: Nothing }));
mock.module("../../updates/update-offer-provider", () => ({
  UpdateOfferProvider: Through,
}));
mock.module("../../updates/use-launch-update", () => ({
  useLaunchUpdate: () => ({ settled: true, phase: "done" }),
}));
afterAll(() => {
  mock.module("react-native", () => reactNative);
});

const { default: RootLayout } = await import("../../../app/_layout");
const { default: IndexRoute } = await import("../../../app/(account)/index");
const { default: WithdrawalByEmailRoute } = await import(
  "../../../app/withdrawal-by-email"
);
const { WithdrawalScreen } = await import("./withdrawal-screen");
const { withdrawalEmailAddress } = await import("./withdrawal-email");

const accountRoutes = (path: string) => {
  if (path === "/") return <IndexRoute />;
  // The native stack keeps the screens below mounted.
  if (path === withdrawalPath)
    return Children.toArray(
      history
        .filter((entry) => entry === withdrawalPath)
        .map(() => createElement(WithdrawalScreen, { orderId }))
    );
  return "an account screen";
};
const routes: Record<string, (path: string) => ReactNode> = {
  "sign-in": () =>
    session.status === "signed-in" ? <Redirect href="/" /> : "sign-in page",
  "withdrawal-by-email": () => <WithdrawalByEmailRoute />,
  "(account)": (path) => (
    <RegistryContext.Provider value={registry}>
      {accountRoutes(path)}
    </RegistryContext.Provider>
  ),
};

const { render, container } = clientRoot({ keepFetch: true });
const shownText = () => container().textContent ?? "";
const until = (check: () => boolean) =>
  act(async () => {
    await Effect.runPromise(eventually(check, shownText));
  });
const press = (label: string) =>
  act(async () =>
    [...container().querySelectorAll<HTMLElement>("button,[role=link]")]
      .find((candidate) => candidate.textContent?.trim() === label)
      ?.click()
  );

const signedInAs = (
  id: string,
  locale?: "de-DE"
): Extract<AuthSessionState, { status: "signed-in" }> => ({
  status: "signed-in",
  user: { id, email: testEmailAddress(id) },
  signedInAt: new Date(Date.UTC(2026, 11, 1)),
  sessionId: `session-${id}`,
  ...(locale && { locale }),
});
const paid = { value: 120_000, exponent: 2, currency: "CZK" } as const;
const quote: CustomerWithdrawalQuote = {
  contractId: orderId,
  contractLabel: "Meeting room, 20 Nov 2026",
  customerName: "Alex Example",
  receiptEmail: testEmailAddress("alex.example"),
  paidAmount: paid,
  refundAmount: paid,
  refundBasis: { kind: "full" },
  refundTermsKey: "full",
  periodEndsAt: "2026-11-22T09:00:00Z",
};
const ownDetails = [
  orderId,
  "alex",
  "Alex Example",
  quote.contractLabel,
  testEmailAddress("alex"),
  testEmailAddress("alex.example"),
];

const en = { locale: "en-US" } as const;
const confirm = m.withdrawalConfirmSubmit({}, en);
const mayHaveArrived = m.withdrawal_signed_out_body({}, en);

/** Opens the withdrawal in the whole app, signed in. */
const openApp = async (
  arrange: (workspace: FakeWorkspace) => void = () => undefined,
  locale?: "de-DE"
) => {
  const data = makeFakeCustomerData("linked");
  data.workspace.withdrawal = quote;
  arrange(data.workspace);
  registry = data.registry;
  session = signedInAs("alex", locale);
  history = ["/reservations", withdrawalPath];
  await render(<RootLayout />);
  return data.workspace;
};
/** The session read's answer. */
const sessionIs = (next: AuthSessionState) =>
  act(async () => {
    session = next;
    notify();
  });
const settledOn = (path: string) => until(() => history.at(-1) === path);

afterEach(async () => {
  await render(null);
  registry.dispose();
  openURL.mockClear();
});

test("opening a withdrawal after the session ended leaves the way to email it on screen", async () => {
  await openApp((workspace) =>
    workspace.fail("getWithdrawalQuote", "session-required")
  );
  // The session read is slow: until it answers, the screen itself says it.
  await until(() => shownText().includes(withdrawalEmailAddress));
  expect(history.at(-1)).toBe(withdrawalPath);

  await sessionIs({ status: "signed-out" });
  await settledOn("/withdrawal-by-email");
  await until(() => shownText().includes(mayHaveArrived));
  expect(shownText()).toContain(withdrawalEmailAddress);
  for (const detail of ownDetails) expect(shownText()).not.toContain(detail);
});

/** Confirms, and answers as `arrange` sets it up. */
const confirmWith =
  (arrange: (workspace: FakeWorkspace) => void) =>
  async (workspace: FakeWorkspace) => {
    await until(() => shownText().includes(confirm));
    arrange(workspace);
    await press(confirm);
  };
const unclear = confirmWith((workspace) => {
  workspace.fail("withdrawFromReservation", "service-unavailable");
  workspace.fail("getWithdrawalQuote", "session-required");
});
const unanswered = confirmWith((workspace) =>
  workspace.fail("withdrawFromReservation", "hang")
);

/**
 * The notice can't know that nothing was submitted, so in every state it says
 * the same: that a confirmation may have arrived.
 */
test.each([
  [
    "a confirmation the session refused",
    async (workspace: FakeWorkspace) => {
      await confirmWith(() =>
        workspace.fail("withdrawFromReservation", "session-required")
      )(workspace);
      await until(() => shownText().includes(withdrawalEmailAddress));
    },
  ],
  ["a confirmation still unanswered", unanswered],
  [
    "an unclear confirmation",
    async (workspace: FakeWorkspace) => {
      await unclear(workspace);
      await until(() => shownText().includes(withdrawalEmailAddress));
    },
  ],
  [
    "a refused repeat of an unclear confirmation",
    async (workspace: FakeWorkspace) => {
      await unclear(workspace);
      await until(() => shownText().includes(withdrawalEmailAddress));
      workspace.fail("withdrawFromReservation", "session-required");
      await press(confirm);
      await until(() =>
        shownText().includes(m.withdrawal_email_instead({}, en))
      );
    },
  ],
  [
    "a statement not confirmed yet",
    () => until(() => shownText().includes(confirm)),
  ],
] as const)("the notice after %s", async (_, arrive) => {
  await arrive(await openApp());
  await sessionIs({ status: "signed-out" });
  await settledOn("/withdrawal-by-email");
  await until(() => shownText().includes(mayHaveArrived));
  expect(shownText()).toContain(withdrawalEmailAddress);
  for (const detail of ownDetails) expect(shownText()).not.toContain(detail);
});

test.each([
  ["left unclear", unclear, "session-required"],
  ["left on its way", unanswered, "session-required"],
  // The quote is read before the confirmation on its way lands.
  ["left on its way, the statement open again", unanswered, undefined],
] as const)(
  "reopening a withdrawal whose confirmation was %s doesn't deny it",
  async (_, leave, quoteFailure) => {
    const workspace = await openApp();
    await leave(workspace);
    if (leave === unclear)
      await until(() => shownText().includes(withdrawalEmailAddress));
    await act(async () => router.back());
    await until(() => shownText().includes("an account screen"));

    if (quoteFailure) workspace.fail("getWithdrawalQuote", quoteFailure);
    await act(async () => go([...history, withdrawalPath]));
    await until(() =>
      shownText().includes(quoteFailure ? withdrawalEmailAddress : confirm)
    );
    await sessionIs({ status: "signed-out" });
    await settledOn("/withdrawal-by-email");
    await until(() => shownText().includes(mayHaveArrived));
    expect(shownText()).toContain(withdrawalEmailAddress);
  }
);

test("closing one of two open withdrawals keeps the way to email the other", async () => {
  const workspace = await openApp();
  const open = () => shownText().split(confirm).length - 1;
  await act(async () => go([...history, withdrawalPath]));
  await until(() => open() === 2);
  await act(async () => router.back());
  await until(() => open() === 1);

  workspace.fail("withdrawFromReservation", "session-required");
  await press(confirm);
  await until(() => shownText().includes(withdrawalEmailAddress));
  await sessionIs({ status: "signed-out" });
  await settledOn("/withdrawal-by-email");
  await until(() => shownText().includes(mayHaveArrived));
});

test("signing in again returns to the reservation, once", async () => {
  await openApp((workspace) =>
    workspace.fail("getWithdrawalQuote", "session-required")
  );
  await sessionIs({ status: "signed-out" });
  await until(() => shownText().includes(mayHaveArrived));
  await press(m.signin_sign_in({}, en));
  await settledOn("/sign-in");
  expect(shownText()).toBe("sign-in page");

  await sessionIs(signedInAs("alex"));
  await settledOn(orderStatusHref(orderId) as string);
  await act(async () => go(["/"]));
  await until(() => history.at(-1) !== "/");
  expect(history.at(-1)).not.toBe(orderStatusHref(orderId) as string);
});

test("another account that signs in isn't taken to the reservation", async () => {
  await openApp();
  await sessionIs({ status: "signed-out" });
  await settledOn("/withdrawal-by-email");
  await press(m.signin_sign_in({}, en));
  await sessionIs(signedInAs("sam"));
  await until(() => !["/", "/sign-in"].includes(history.at(-1) ?? "/"));
  expect(history.at(-1)).not.toContain(orderId);
});

test("Android's Back goes on to sign-in, not out of the app or in a circle", async () => {
  await openApp();
  await sessionIs({ status: "signed-out" });
  await settledOn("/withdrawal-by-email");
  await act(async () => go(["/withdrawal-by-email"]));
  await until(() => hardwareBack.size > 0);
  await act(async () => {
    expect([...hardwareBack].some((listener) => listener())).toBe(true);
  });
  await settledOn("/sign-in");

  // The page is read: a later signed-in address goes to sign-in as ever.
  await act(async () => go(["/reservations"]));
  await settledOn("/sign-in");
});

test("Back to the screen before it leads to sign-in too", async () => {
  await openApp();
  await sessionIs({ status: "signed-out" });
  await settledOn("/withdrawal-by-email");
  await act(async () => router.back());
  await settledOn("/sign-in");
});

test("the notice keeps the language the customer was reading", async () => {
  await openApp(undefined, "de-DE");
  await until(() => shownText() !== "");
  await sessionIs({ status: "signed-out" });
  await until(() =>
    shownText().includes(m.withdrawal_signed_out_body({}, { locale: "de-DE" }))
  );
});

test.each([
  [
    "a withdrawal already received",
    (workspace: FakeWorkspace) => {
      workspace.withdrawal = "already_withdrawn";
    },
    withdrawalPath,
  ],
  ["any other screen", () => undefined, "/reservations"],
] as const)(
  "a session that ends on %s goes straight to sign-in",
  async (_, arrange, path) => {
    await openApp(arrange);
    if (path === withdrawalPath)
      await until(() =>
        shownText().includes(m.withdrawal_refused_already({}, en))
      );
    else await act(async () => router.back());
    await sessionIs({ status: "signed-out" });
    await settledOn("/sign-in");
  }
);

test("the notice's address opens an email", async () => {
  await openApp();
  await sessionIs({ status: "signed-out" });
  await until(() => shownText().includes(mayHaveArrived));
  await press(withdrawalEmailAddress);
  await until(() => openURL.mock.calls.length === 1);
  expect(openURL).toHaveBeenCalledWith(`mailto:${withdrawalEmailAddress}`);
});
