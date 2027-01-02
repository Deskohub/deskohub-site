import { describe, expect, mock, spyOn, test } from "bun:test";
import {
  CustomerReservationOrderId,
  type CustomerReservationSummary,
} from "@deskohub/workspace-customer-api";
import { RegistryContext } from "@effect/atom-react";
import { Effect, Layer, Option, Result } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { AtomRegistry } from "effect/reactivity";
import { AsyncResult } from "effect/reactivity";
import type { ReactElement } from "react";
import { apiOrigin } from "../../auth/auth-client";
import { orderStatusHref } from "../../booking/booking-routes";
import { OpenOrder, openOrdersAtom } from "../../booking/checkout/open-orders";
import { bookingOfferingsAtom } from "../../booking/data/booking-queries";
import { makeFakeCheckout } from "../../booking/testing/fake-checkout";
import { sampleHeldOrder } from "../../booking/testing/sample-held-order";
import { CustomerApi } from "../../customer-api/customer-api.service";
import { accountAtom } from "../../customer-api/customer-data-runtime";
import { nativeCustomerApiTransport } from "../../customer-api/platform-transports";
import {
  makeCustomerDataRegistry,
  makeFakeCustomerData,
  settle,
} from "../../customer-api/testing/customer-data-test-registry";
import {
  fakeCustomerDataLayer,
  makeFakeDevice,
} from "../../customer-api/testing/fake-customer-data";
import {
  FakeWorkspace,
  fakeWorkspaceHttpClient,
  fakeWorkspaceOrigin,
} from "../../customer-api/testing/fake-workspace";
import { sampleLaterMeetingRoom } from "../../customer-api/testing/sample-fixtures";
import { withSampleHistory } from "../../customer-api/testing/sample-history";
import { AppLocaleProvider } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { heldPassesAtom, passCatalogAtom } from "../../passes/pass-reads";
import { sitePageUrl } from "../../routing/site-page";
import { quietly } from "../../testing/eventually";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";
import { TestWindowDimensions } from "../../testing/window-dimensions";
import {
  findAll,
  flatStyle,
  hostTree,
  textOf,
} from "../../ui/testing/element-tree";
import { radius } from "../../ui/tokens";
import { ticketBadge } from "./booking-ticket-text";
import { invitedReservationsAtom } from "./invited-reservations";
import {
  reservationHistoryAtom,
  reservationsListAtom,
} from "./reservations-list-state";
import {
  pastVisitsApiLayer,
  samplePastVisits,
} from "./testing/past-visits-sample";

const pushed: unknown[] = [];
mock.module("expo-router", () =>
  expoRouterStandIn({
    useRouter: () => ({ push: (href: unknown) => pushed.push(href) }),
  })
);

const openedPages: Array<string> = [];
// How many next pages the browser blocks.
let blockedPages = 0;
mock.module("../../routing/open-site-page", () => ({
  appBrowserTabColors: {},
  openSitePage: async (url: string) => {
    if (blockedPages > 0) {
      blockedPages -= 1;
      throw new Error("blocked");
    }
    openedPages.push(url);
    return { type: "opened" };
  },
}));

const { InvitedReservations, ReservationGroupsView, ReservationsListScreen } =
  await import("./reservations-list-screen");
const toasts = await import("../../ui/toast");
const { ToastProvider } = toasts;

const screenHosts = (
  registry: AtomRegistry.AtomRegistry,
  screen: ReactElement = <ReservationsListScreen />,
  dimensions = { width: 360, height: 780, fontScale: 1 }
) => {
  const within = (node: ReactElement) => (
    <RegistryContext.Provider value={registry}>
      <AppLocaleProvider locale="en-US">
        <TestWindowDimensions value={{ ...dimensions, scale: 2 }}>
          <ToastProvider>{node}</ToastProvider>
        </TestWindowDimensions>
      </AppLocaleProvider>
    </RegistryContext.Provider>
  );
  const { error } = console;
  const warnings = spyOn(console, "error").mockImplementation((...args) => {
    if (!/incorrect casing|does not recognize the/.test(String(args[0])))
      error(...args);
  });
  try {
    return hostTree(screen, within);
  } finally {
    warnings.mockRestore();
  }
};

const screenText = (registry: AtomRegistry.AtomRegistry) =>
  findAll(screenHosts(registry), "Text").map(textOf).join("\n");

const groupHosts = (
  registry: AtomRegistry.AtomRegistry,
  filter: "upcoming" | "history",
  initial = false,
  dimensions?: { width: number; height: number; fontScale: number }
) => {
  const shown = AsyncResult.value(registry.get(reservationsListAtom));
  if (Option.isNone(shown)) throw new Error("Expected reservation history");
  return screenHosts(
    registry,
    <ReservationGroupsView
      groups={shown.value.groups}
      onCheckAgain={() => undefined}
      savedNotice={null}
      unreachable={false}
      passes={{
        held: [],
        unlimited: [],
        initial,
        failed: false,
        refreshing: false,
        refresh: () => undefined,
      }}
      filter={filter}
      fresh
    />,
    dimensions
  );
};

test.each([
  { width: 360, height: 780, fontScale: 1 },
  { width: 360, height: 780, fontScale: 1.3 },
  { width: 360, height: 780, fontScale: 2 },
  { width: 996, height: 1032, fontScale: 1 },
])(
  "reserves the empty booking prompt while passes load at $width dp and $fontScale font scale",
  async (dimensions) => {
    const workspace = withSampleHistory(
      FakeWorkspace.forKind("linked"),
      "empty"
    );
    const { registry } = makeFakeCustomerData("linked", workspace);
    const release = registry.mount(reservationHistoryAtom);
    try {
      await settle(registry, reservationHistoryAtom);
      await settle(registry, bookingOfferingsAtom("en-US"));
      const pending = groupHosts(registry, "upcoming", true, dimensions);
      const resolved = groupHosts(registry, "upcoming", false, dimensions);
      const blocks = findAll(pending, "Animated.View").map(({ props }) =>
        flatStyle(props.style)
      );
      expect(blocks).toContainEqual(
        expect.objectContaining({ width: "78%", height: 32 })
      );
      expect(blocks).toContainEqual(
        expect.objectContaining({ width: "60%", height: "100%" })
      );
      expect(blocks).toContainEqual(
        expect.objectContaining({
          width: "100%",
          height: "100%",
          borderRadius: radius.pill,
        })
      );
      expect(
        findAll(resolved, "View").some(
          ({ props }) =>
            props["aria-label"] ===
            m.booking_browse_date_label({}, { locale: "en-US" })
        )
      ).toBe(true);
      const slots = findAll(pending, "View").filter(
        ({ props }) => props["aria-hidden"] && props.pointerEvents === "none"
      );
      expect(slots).toHaveLength(2);
      const labels = findAll(resolved, "Text");
      for (const [index, slot] of slots.entries()) {
        const [label] = findAll(slot, "Text");
        const visible = index === 0 ? labels[0] : labels.at(-1);
        if (!label || !visible) throw new Error("Missing booking prompt label");
        expect(textOf(label)).toBe(textOf(visible));
        expect(flatStyle(label.props.style).lineHeight).toBe(
          flatStyle(visible.props.style).lineHeight
        );
      }
      const buttons = findAll(pending, "Pressable");
      expect(buttons).toHaveLength(1);
      expect(buttons[0]?.props.disabled).toBe(true);
    } finally {
      release();
      registry.dispose();
    }
  }
);

test.each(["empty", "nothing-upcoming"] as const)(
  "only offers the calendar without undated rows (%s)",
  async (kind) => {
    const workspace = withSampleHistory(FakeWorkspace.forKind("linked"), kind);
    const { registry } = makeFakeCustomerData("linked", workspace);
    const release = registry.mount(reservationHistoryAtom);
    try {
      await settle(registry, reservationHistoryAtom);
      await settle(registry, bookingOfferingsAtom("en-US"));
      const tree = groupHosts(registry, "upcoming");
      expect(
        findAll(tree, "View").some(
          ({ props }) =>
            props["aria-label"] ===
            m.booking_browse_date_label({}, { locale: "en-US" })
        )
      ).toBe(kind === "empty");
      expect(findAll(tree, "Pressable").length).toBeGreaterThan(0);
    } finally {
      release();
      registry.dispose();
    }
  }
);

test.each(["completion-required", "linked"] as const)(
  "lists invitations independently of own history for a %s account",
  async (kind) => {
    const sample = FakeWorkspace.forKind(kind).data;
    const invitation = sample.invited?.current[0];
    if (!invitation?.bookedBy.name) throw new Error("Expected a sample invite");
    const workspace = new FakeWorkspace(sample);

    workspace.fail("listReservations", "service-unavailable");
    const { registry } = makeFakeCustomerData(kind, workspace);

    const releaseAccount = registry.mount(accountAtom);
    const releaseInvitations = registry.mount(invitedReservationsAtom);
    const releaseHistory =
      kind === "linked" ? registry.mount(reservationHistoryAtom) : undefined;
    try {
      await settle(registry, accountAtom);
      expect(
        Result.isSuccess(await settle(registry, invitedReservationsAtom))
      ).toBe(true);
      if (kind === "linked") {
        expect(
          Result.isFailure(await settle(registry, reservationHistoryAtom))
        ).toBe(true);
      } else {
        expect(workspace.calls).not.toContain("listReservations");
      }
      const text = screenText(registry);
      expect(text).toContain(invitation.bookedBy.name);
      const cancelled = m.reservationStatusCancelled({}, { locale: "en-US" });
      expect(text).not.toContain(cancelled);
    } finally {
      releaseAccount();
      releaseInvitations();
      releaseHistory?.();
      registry.dispose();
    }
  }
);

test("Upcoming excludes cancelled invitations while Invited keeps them", async () => {
  const workspace = withSampleHistory(
    FakeWorkspace.forKind("linked"),
    "cancelled-invitation"
  );
  const { registry } = makeFakeCustomerData("linked", workspace);
  const release = [
    registry.mount(accountAtom),
    registry.mount(invitedReservationsAtom),
    registry.mount(reservationHistoryAtom),
  ];
  try {
    await settle(registry, accountAtom);
    await settle(registry, reservationHistoryAtom);
    await settle(registry, invitedReservationsAtom);
    const cancelled = m.reservationStatusCancelled({}, { locale: "en-US" });
    expect(screenText(registry)).not.toContain(cancelled);
    expect(
      findAll(
        screenHosts(registry, <InvitedReservations standalone />),
        "Text"
      ).map(textOf)
    ).toContain(cancelled);
  } finally {
    for (const dispose of release) dispose();
    registry.dispose();
  }
});

test("Invited shows row placeholders and retries a failed read", async () => {
  const workspace = FakeWorkspace.forKind("linked");
  workspace.fail("listInvitedReservations", "service-unavailable");
  const { registry } = makeFakeCustomerData("linked", workspace);
  const render = () =>
    screenHosts(registry, <InvitedReservations standalone />);
  const release = registry.mount(invitedReservationsAtom);
  try {
    expect(
      findAll(render(), "View").some(
        ({ props }) => props.role === "progressbar"
      )
    ).toBe(true);
    expect(
      Result.isFailure(await settle(registry, invitedReservationsAtom))
    ).toBe(true);
    const failed = render();
    expect(findAll(failed, "Text").map(textOf)).toContain(
      m.account_retry({}, { locale: "en-US" })
    );
    const retry = findAll(failed, "Pressable").find(
      ({ props }) => props.role === "button"
    );
    if (typeof retry?.props.onPress !== "function")
      throw new Error("Missing invitation retry");
    retry.props.onPress();
    expect(
      Result.isSuccess(await settle(registry, invitedReservationsAtom))
    ).toBe(true);
    expect(findAll(render(), "Text").map(textOf)).not.toContain(
      m.account_retry({}, { locale: "en-US" })
    );
  } finally {
    release();
    registry.dispose();
  }
});

test("Today invitation list shows current invitations only", async () => {
  const sample = FakeWorkspace.forKind("linked").data;
  const current = sample.invited?.current[0];
  if (!current) throw new Error("Expected a sample invite");
  const currentReservation = {
    ...current,
    bookedBy: { name: "Current Booker" },
  };
  const workspace = new FakeWorkspace({
    ...sample,
    invited: {
      current: [currentReservation],
      past: [
        {
          ...current,
          orderId: CustomerReservationOrderId.make(
            "sample-order-office-invited-past"
          ),
          bookedBy: { name: "Past Booker" },
        },
      ],
    },
  });
  const { registry } = makeFakeCustomerData("linked", workspace);
  const releaseAccount = registry.mount(accountAtom);
  const releaseInvitations = registry.mount(invitedReservationsAtom);
  try {
    await settle(registry, accountAtom);
    await settle(registry, invitedReservationsAtom);
    const text = findAll(
      screenHosts(registry, <InvitedReservations currentOnly />),
      "Text"
    )
      .map(textOf)
      .join("\n");
    expect(text).toContain("Current Booker");
    expect(text).not.toContain("Past Booker");
  } finally {
    releaseAccount();
    releaseInvitations();
    registry.dispose();
  }
});

test("empty history shows a pass catalog outage and retry restores the Unlimited period", async () => {
  const workspace = FakeWorkspace.forKind("linked");
  const base = fakeCustomerDataLayer({ workspace, device: makeFakeDevice() });
  const locale = "en-US" as const;
  let catalogAvailable = false;
  const transport = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(Effect.service(HttpClient.HttpClient), (fallback) =>
      HttpClient.make((request, url) => {
        const respond = (body: unknown, status = 200) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json(body, { status }))
          );
        switch (url.pathname.replace(/\/$/, "")) {
          case "/api/customer/reservations":
            return respond({ current: [], past: [], unavailable: [] });
          case "/api/customer/passes/catalog":
            return catalogAvailable
              ? respond({
                  entryPacks: [],
                  unlimited: [],
                  unlimitedCoffeePrice: {
                    currency: "CZK",
                    value: 0,
                    exponent: 2,
                  },
                  entryPackCoffeePrice: {
                    currency: "CZK",
                    value: 0,
                    exponent: 2,
                  },
                })
              : respond({ _tag: "CustomerServiceUnavailable" }, 503);
          case "/api/customer/passes":
            return respond({
              held: [
                {
                  kind: "unlimited",
                  status: "active",
                  tier: "reserved-desk",
                  passId: "dd7dea68-2624-4ed3-acf5-7d3f2d4a8427",
                  validFrom: "2026-11-08",
                  lastUsableDate: "2026-12-07",
                  today: { date: "2026-11-22", day: 15, totalDays: 30 },
                },
              ],
              boughtForOthers: [],
            });
          default:
            return fallback.execute(request);
        }
      })
    )
  ).pipe(Layer.provide(fakeWorkspaceHttpClient(workspace)));
  const api = Layer.fresh(CustomerApi.Default).pipe(
    Layer.provide(
      nativeCustomerApiTransport({
        apiOrigin: fakeWorkspaceOrigin,
        readSessionCookie: Effect.succeed(""),
      })
    ),
    Layer.provide(transport)
  );
  const registry = makeCustomerDataRegistry(Layer.mergeAll(base, api));
  const release = [
    registry.mount(accountAtom),
    registry.mount(reservationHistoryAtom),
    registry.mount(passCatalogAtom),
    registry.mount(heldPassesAtom(locale)),
  ];
  try {
    await settle(registry, accountAtom);
    await settle(registry, reservationHistoryAtom);
    await settle(registry, passCatalogAtom);
    const outage = screenText(registry);
    expect(outage).toContain(m.passes_load_failed({}, { locale }));
    expect(outage).toContain(m.account_retry({}, { locale }));
    expect(outage).not.toContain(m.reservations_none_yet({}, { locale }));

    catalogAvailable = true;
    registry.refresh(passCatalogAtom);
    await settle(registry, passCatalogAtom);
    await settle(registry, heldPassesAtom(locale));
    const recovered = screenText(registry);
    expect(recovered).toContain(m.passes_door_code({}, { locale }));
    expect(recovered).not.toContain(m.passes_load_failed({}, { locale }));
  } finally {
    for (const dispose of release) dispose();
    registry.dispose();
  }
});

/**
 * The linked account's screen over three past coworking visits paid with
 * money, except as `settled` names (undefined: no settlement), with the pass
 * rollout open and no pass held.
 */
const withPastVisits = async (
  settled: Readonly<Record<string, string | undefined>>,
  check: (hosts: ReturnType<typeof hostTree>) => void,
  current: ReadonlyArray<CustomerReservationSummary> = [],
  filter: "upcoming" | "history" = "history"
) => {
  const workspace = FakeWorkspace.forKind("linked");
  const base = fakeCustomerDataLayer({ workspace, device: makeFakeDevice() });
  const locale = "en-US" as const;
  const past = samplePastVisits(3).map(({ settlement, ...visit }) => {
    const value = Object.hasOwn(settled, visit.orderId)
      ? settled[visit.orderId]
      : settlement;
    return value === undefined ? visit : { ...visit, settlement: value };
  });
  const api = pastVisitsApiLayer({ workspace, past, current });
  const registry = makeCustomerDataRegistry(Layer.mergeAll(base, api));
  const release = [
    registry.mount(accountAtom),
    registry.mount(reservationHistoryAtom),
    registry.mount(passCatalogAtom),
    registry.mount(heldPassesAtom(locale)),
  ];
  try {
    await settle(registry, accountAtom);
    await settle(registry, reservationHistoryAtom);
    await settle(registry, passCatalogAtom);
    await settle(registry, heldPassesAtom(locale));
    check(
      filter === "history"
        ? groupHosts(registry, "history")
        : screenHosts(registry)
    );
  } finally {
    for (const dispose of release) dispose();
    registry.dispose();
  }
};

test("Upcoming is the initial filter and omits past reservations", async () => {
  await withPastVisits(
    {},
    (hosts) => {
      const tabs = findAll(hosts, "Pressable").filter(
        (pressable) => pressable.props.role === "tab"
      );
      expect(tabs).toHaveLength(3);
      expect(
        tabs.filter((tab) => tab.props["aria-selected"] === true)
      ).toHaveLength(1);
      expect(savingsLinks(hosts)).toHaveLength(0);
    },
    [],
    "upcoming"
  );
});

const savingsLinks = (hosts: ReturnType<typeof hostTree>) =>
  findAll(hosts, "Pressable").filter(
    (pressable) =>
      pressable.props["aria-label"] ===
      m.reservations_save_with_passes({}, { locale: "en-US" })
  );

test("History shows all visits and the savings link", async () => {
  await withPastVisits({ "sample-visit-1": "entry-pack" }, (hosts) => {
    const [link] = savingsLinks(hosts);
    expect(savingsLinks(hosts)).toHaveLength(1);
    const texts = findAll(hosts, "Text").map(textOf);
    const showAll = texts.indexOf(
      m.reservations_show_all_past({}, { locale: "en-US" })
    );
    const savings = texts.indexOf(
      m.reservations_save_with_passes({}, { locale: "en-US" })
    );
    expect(showAll).toBe(-1);
    expect(savings).toBeGreaterThan(-1);
    expect(link?.props.role).toBe("link");
  });
});

test("the savings link opens Pricing in the app's language, unselected", async () => {
  await withPastVisits({}, (hosts) => {
    openedPages.length = 0;
    const press = savingsLinks(hosts)[0]?.props.onPress as () => void;
    press();
    expect(openedPages).toEqual([sitePageUrl("/pricing", apiOrigin, "en-US")]);
    expect(new URL(openedPages[0] ?? "").search).toBe("");

    // Enter follows it too, on the web, where the link has no href.
    openedPages.length = 0;
    const keyDown = savingsLinks(hosts)[0]?.props.onKeyDown as (event: {
      nativeEvent: { key: string };
      preventDefault: () => void;
    }) => void;
    keyDown({ nativeEvent: { key: "Enter" }, preventDefault: () => undefined });
    expect(openedPages).toHaveLength(1);
  });
});

test("visits paid with an Entry pack offer no savings link, and carry its label", async () => {
  await withPastVisits(
    {
      "sample-visit-1": "entry-pack",
      "sample-visit-2": "entry-pack",
      "sample-visit-3": "entry-pack",
    },
    (hosts) => {
      expect(savingsLinks(hosts)).toHaveLength(0);
      expect(
        findAll(hosts, "Text")
          .map(textOf)
          .filter(
            (text) => text === m.passes_paid_with_pack({}, { locale: "en-US" })
          ).length
      ).toBeGreaterThan(0);
    }
  );
});

test("free, unsettled and unknown settlements offer no savings link", async () => {
  await withPastVisits(
    {
      "sample-visit-1": "free",
      // A refunded order, or a value a later server adds.
      "sample-visit-2": undefined,
      "sample-visit-3": "voucher",
    },
    (hosts) => {
      expect(savingsLinks(hosts)).toHaveLength(0);
    }
  );
});

test("an upcoming Entry pack visit keeps the withdrawal the server offers", async () => {
  const room = sampleLaterMeetingRoom(new Date());
  const current = [
    { ...room, settlement: "entry-pack" },
    {
      ...room,
      id: "sample-reservation-room-later-2",
      orderId: CustomerReservationOrderId.make("sample-room-later-2"),
      settlement: "entry-pack",
    },
  ];
  await withPastVisits(
    {},
    (hosts) => {
      const texts = findAll(hosts, "Text").map(textOf);
      // The next visit's ticket and the later visit's row each carry both.
      expect(
        texts.filter(
          (text) => text === m.passes_paid_with_pack({}, { locale: "en-US" })
        )
      ).toHaveLength(2);
      expect(
        texts.filter(
          (text) =>
            text === m.reservationWithdrawalAction({}, { locale: "en-US" })
        )
      ).toHaveLength(2);
    },
    current,
    "upcoming"
  );
});

test("a blocked Pricing page shows the neutral toast", async () => {
  const shown: Array<{ readonly tone?: string }> = [];
  const useToast = spyOn(toasts, "useToast").mockReturnValue({
    show: (toast) => {
      shown.push(toast);
    },
  });
  try {
    blockedPages = 1;
    await withPastVisits({}, (hosts) => {
      const press = savingsLinks(hosts)[0]?.props.onPress as () => void;
      press();
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shown).toHaveLength(1);
    expect(shown[0]?.tone).toBe("neutral");
  } finally {
    blockedPages = 0;
    useToast.mockRestore();
  }
});

describe("an order the list doesn't have yet", () => {
  /** An account without reservations or invitations, its list read. */
  const openEmpty = async (order: (held: OpenOrder) => OpenOrder) => {
    const checkout = await makeFakeCheckout();
    const { registry, workspace } = checkout;
    const nothing = { current: [], past: [], unavailable: [] };
    workspace.data = { ...workspace.data, history: nothing, invited: nothing };
    registry.mount(reservationsListAtom);
    registry.mount(invitedReservationsAtom);
    await settle(registry, accountAtom);
    await settle(registry, reservationsListAtom);
    await settle(registry, invitedReservationsAtom);
    registry.set(
      openOrdersAtom,
      new Map([["order-1", order(sampleHeldOrder(checkout, "order-1"))]])
    );
    return checkout;
  };
  const reads = ({ workspace }: { workspace: FakeWorkspace }) =>
    workspace.calls.filter((call) => call === "listReservations").length;
  const press = (registry: AtomRegistry.AtomRegistry, label?: string) => {
    for (const host of findAll(screenHosts(registry), "Pressable")) {
      const { onPress, role } = host.props;
      if (typeof onPress !== "function") continue;
      if (
        label === undefined
          ? role === "link"
          : findAll(host, "Text").some((text) => textOf(text) === label)
      )
        onPress();
    }
  };

  test.each([
    ["left unpaid", (held: OpenOrder) => held, false],
    [
      "sent for payment",
      ({ attempt, request }: OpenOrder) =>
        OpenOrder.Sent({
          attempt,
          request,
          sentBy: undefined,
          status: "pending",
        }),
      true,
    ],
  ] as const)(
    "%s, opens from the list in place of the invitation to book",
    async (_, order, confirming) => {
      const checkout = await openEmpty(order);
      const { registry } = checkout;
      try {
        const text = screenText(registry);
        expect(text).not.toContain(
          m.reservations_none_yet({}, { locale: "en-US" })
        );
        expect(
          text.includes(
            m.reservations_payment_confirming({}, { locale: "en-US" })
          )
        ).toBe(confirming);

        pushed.length = 0;
        press(registry);
        expect(pushed).toContainEqual(
          orderStatusHref(CustomerReservationOrderId.make("order-1"))
        );

        // The customer can ask for the list again at once.
        const before = reads(checkout);
        press(registry, m.reservations_check_again({}, { locale: "en-US" }));
        await settle(registry, reservationHistoryAtom);
        expect(reads(checkout) - before).toBe(confirming ? 1 : 0);
      } finally {
        checkout.dispose();
      }
    }
  );

  test("with an unknown payment after its visit, shows so among the past ones", async () => {
    const checkout = await openEmpty(({ attempt, request }) =>
      OpenOrder.Sent({
        attempt,
        request: {
          ...request,
          selection: { ...request.selection, date: "2026-01-05" },
        },
        sentBy: undefined,
        status: "pending",
      })
    );
    const { registry } = checkout;
    try {
      const confirming = m.reservations_payment_confirming(
        {},
        { locale: "en-US" }
      );
      const textIn = (filter: "upcoming" | "history") =>
        findAll(groupHosts(registry, filter), "Text").map(textOf);
      expect(textIn("upcoming")).not.toContain(confirming);
      expect(textIn("history")).toContain(confirming);
      expect(textIn("history")).toContain(
        ticketBadge("pending", "en-US").label
      );

      pushed.length = 0;
      for (const { props } of findAll(
        groupHosts(registry, "history"),
        "Pressable"
      )) {
        if (props.role === "link" && typeof props.onPress === "function")
          props.onPress();
      }
      expect(pushed).toContainEqual(
        orderStatusHref(CustomerReservationOrderId.make("order-1"))
      );
    } finally {
      checkout.dispose();
    }
  });

  test("still shows when the list can't be read at all", async () => {
    const checkout = await makeFakeCheckout();
    const { registry, workspace } = checkout;
    try {
      workspace.fail("listReservations", "service-unavailable");
      registry.set(
        openOrdersAtom,
        new Map([["order-1", sampleHeldOrder(checkout, "order-1")]])
      );
      registry.mount(reservationsListAtom);
      await Effect.runPromise(quietly);
      const list = registry.get(reservationsListAtom);
      expect(AsyncResult.isFailure(list)).toBe(true);
      expect(
        Option.map(AsyncResult.value(list), ({ groups }) => groups.empty)
      ).toEqual(Option.some(false));
    } finally {
      checkout.dispose();
    }
  });
});
