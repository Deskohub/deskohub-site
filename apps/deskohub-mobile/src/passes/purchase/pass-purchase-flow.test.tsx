import { expect, mock, test } from "bun:test";
import assert from "node:assert/strict";
import { testEmailAddress } from "@deskohub/test-email";
import {
  BeginCustomerPassPurchase,
  type CustomerPassCatalog,
  type CustomerPassPurchase,
  type CustomerPassPurchasePrice,
  SubmitCustomerPassPurchase,
  UpdateCustomerPassPurchasePrice,
} from "@deskohub/workspace-customer-api";
import { RegistryContext } from "@effect/atom-react";
import { Context, Effect, Layer, Option, Schema, Struct } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  act,
  createContext,
  type ReactNode,
  useContext,
  useEffect,
} from "react";
import { PaymentBrowser } from "../../booking/payment-browser.service";
import {
  addDays,
  addMonths,
  pragueToday,
} from "../../booking/selection/prague-date";
import type {
  BookingBarAction,
  BookingBarSummary,
} from "../../booking/ui/booking-bar";
import { formatPragueDate } from "../../booking/ui/prague-date-format";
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
import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";
import { formatMoney } from "../../i18n/money-format";
import { clientRoot } from "../../testing/client-root";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";
import { TestWindowDimensions } from "../../testing/window-dimensions";

let locale: AppLocale = "en-US";
let routeFocused = true;
const RouteFocus = createContext(true);
const navigate = mock((_href: unknown) => undefined);
const openHosted = mock(
  async (_url: string, _redirect: string) => "dismissed" as const
);

mock.module("expo-router", () => ({
  ...expoRouterStandIn({
    useIsFocused: () => useContext(RouteFocus),
    useFocusEffect: (effect: () => undefined | (() => void)) => {
      const focused = useContext(RouteFocus);
      useEffect(() => (focused ? effect() : undefined), [effect, focused]);
    },
    useLocalSearchParams: () => ({
      tier: "reserved-desk",
      size: "10",
      startDate: "2026-12-01",
      email: testEmailAddress("ignored"),
    }),
    useRouter: () => ({ replace: navigate, canGoBack: () => false }),
  }),
  Stack: { Screen: () => null },
}));
mock.module("../../i18n/locale-context", () => ({
  useAppLocale: () => locale,
  useProvidedAppLocale: () => locale,
}));
mock.module("../../booking/payment-browser", () => ({
  paymentBrowserLayer: Layer.succeed(PaymentBrowser, {
    open: (url, redirect) => Effect.promise(() => openHosted(url, redirect)),
  }),
  usePaymentBrowserWarmUp: () => undefined,
}));
const pendingRate = mock((_width: number | undefined) => undefined);
const summaries: (BookingBarSummary | undefined)[] = [];
mock.module("../../booking/ui/booking-bar", () => ({
  BookingBar: ({
    action,
    summary,
  }: {
    action: BookingBarAction;
    summary?: BookingBarSummary;
  }) => {
    summaries.push(summary);
    if (summary?.price.kind === "loading-rate")
      pendingRate(summary.priceMinWidth);
    return (
      <button
        type="button"
        id="continue"
        onClick={action.onPress}
        disabled={action.disabled || action.busy}
      >
        {action.label}
      </button>
    );
  },
}));
mock.module("../../ui/async-states", () => ({
  ErrorState: ({ message }: { message: string }) => <output>{message}</output>,
}));
mock.module("../../ui/app-bar", () => ({
  AppBar: ({ title, onBack }: { title: string; onBack: () => void }) => (
    <button type="button" id="back" onClick={onBack}>
      {title}
    </button>
  ),
}));
mock.module("../../booking/ui/booking-steps", () => ({
  BookingSteps: () => null,
}));
mock.module("../../ui/notice", () => ({
  Notice: ({ message }: { message: string | undefined }) =>
    message === undefined ? null : <div id="notice">{message}</div>,
}));
mock.module("../../ui/scroll-screen", () => ({
  ScrollScreen: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
mock.module("../../updates/update-offer-card", () => ({
  QuietUpdateOffer: () => null,
}));
mock.module("./pass-purchase-skeleton", () => ({
  PassPurchaseSkeleton: () => <div id="pending" />,
}));
mock.module("./choose/pass-choose", () => ({
  PassChoose: ({
    selection,
  }: {
    selection: { tier: string; size: number };
  }) => (
    <output id="choice">
      {selection.tier}/{selection.size}
    </output>
  ),
}));

const actualDetails = { ...(await import("./pass-purchase-details")) };
mock.module("./pass-purchase-details", () => ({
  ...actualDetails,
  PassPurchaseDetails: ({
    details,
    onChange,
  }: Parameters<typeof actualDetails.PassPurchaseDetails>[0]) => (
    <button
      type="button"
      id="gift"
      onClick={() =>
        onChange({
          ...details,
          gift: true,
          holderEmail:
            details.holderEmail === testEmailAddress("gift")
              ? testEmailAddress("change")
              : testEmailAddress("gift"),
          recipientName: "Synthetic Holder",
          invoice: {
            ...details.invoice,
            billing: "business",
            company: {
              legalName: "Synthetic Company",
              companyId: "01234567",
              vatId: "",
              address: {
                line1: "Example 1",
                city: "Praha",
                postalCode: "18000",
                country: "CZ",
              },
            },
          },
        })
      }
    >
      Gift
    </button>
  ),
}));
const actualReview = { ...(await import("./pass-purchase-review")) };
mock.module("./pass-purchase-review", () => ({
  ...actualReview,
  PassPurchaseReview: ({
    checked,
    onToggle,
    onCode,
    quote,
  }: Parameters<typeof actualReview.PassPurchaseReview>[0]) => (
    <>
      <button
        type="button"
        id="agreement"
        aria-pressed={checked}
        onClick={onToggle}
      >
        {quote.price.fingerprint}
      </button>
      <button type="button" id="apply-code" onClick={() => onCode("DEMO")}>
        Apply code
      </button>
    </>
  ),
}));

// A rollback puts back a server from before this field, which refuses it.
const EarlierBeginPurchase = Schema.Struct(
  Struct.omit(BeginCustomerPassPurchase.fields, ["discountCodeOrderId"])
);

const { passCatalogAtom } = await import("../pass-reads");
const { PassPurchaseScreen } = await import("./pass-purchase-screen");
const { render, container } = clientRoot({ keepFetch: true });
const money = (value: number) => ({ value, currency: "CZK", exponent: 2 });
const price = (
  value: number,
  fingerprint: string
): CustomerPassPurchasePrice => ({
  subtotal: money(value),
  total: money(value),
  fingerprint: fingerprint.repeat(64),
  discounts: [],
});
const offeredPack = {
  kind: "entry-pack",
  tier: "reserved-desk",
  size: 10,
} as const;
const catalog: CustomerPassCatalog = {
  entryPacks: [
    {
      product: offeredPack,
      price: money(309000),
      validityMonths: 6,
    },
  ],
  unlimited: [
    {
      product: { kind: "unlimited", tier: "reserved-desk" },
      price: money(309000),
      validityDays: 30,
    },
  ],
  unlimitedCoffeePrice: money(0),
  entryPackCoffeePrice: money(5000),
};

const button = async (id: string) => {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const control = container().querySelector<HTMLButtonElement>(`#${id}`);
    if (control !== null) return control;
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  }
  throw new Error(`Expected button ${id}`);
};

const press = async (id: string) => {
  const control = await button(id);
  await act(async () => {
    control.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
};

for (const { language, kind } of [
  { language: "en-US", kind: "entry-pack" },
  { language: "cs-CZ", kind: "unlimited" },
] as const) {
  test(`${kind} retains the title and fallback Back action on catalog failure`, async () => {
    locale = language;
    navigate.mockClear();
    pendingRate.mockClear();
    const { registry } = makeFakeCustomerData();
    try {
      await render(
        <RegistryContext.Provider value={registry}>
          <PassPurchaseScreen key={kind} kind={kind} />
        </RegistryContext.Provider>
      );
      const title = (await button("back")).textContent;
      expect(title).toBeTruthy();
      expect(pendingRate).toHaveBeenCalledWith(language === "cs-CZ" ? 97 : 117);
      await act(async () => {
        expect(await settle(registry, passCatalogAtom)).toMatchObject({
          _tag: "Failure",
        });
      });
      expect(container().querySelector("output")).not.toBeNull();
      expect((await button("back")).textContent).toBe(title);
      await press("back");
      expect(navigate).toHaveBeenCalledWith("/book");
    } finally {
      registry.dispose();
    }
  });

  test.each(["current", "earlier"] as const)(
    `pass purchase repricing and hosted return in ${language} with the %s server`,
    async (server) => {
      locale = language;
      routeFocused = true;
      navigate.mockClear();
      openHosted.mockClear();
      const workspace = FakeWorkspace.forKind("linked");
      const submitCalls: SubmitCustomerPassPurchase[] = [];
      const codeUpdates: UpdateCustomerPassPurchasePrice[] = [];
      const beginCalls: BeginCustomerPassPurchase[] = [];
      const finishBegin = Promise.withResolvers<void>();
      const finishAcceptedBegin = Promise.withResolvers<void>();
      const startDateOrderIds: (string | null)[] = [];
      const refusedOrderIds: string[] = [];
      let catalogAvailable = true;
      let replaced = false;
      let quote: CustomerPassPurchase | undefined;
      const fixture = Layer.effect(
        HttpClient.HttpClient,
        Effect.map(Effect.service(HttpClient.HttpClient), (fallback) =>
          HttpClient.make((request, url) =>
            Effect.gen(function* () {
              if (url.pathname === "/api/customer/passes/catalog") {
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json(
                    catalogAvailable
                      ? catalog
                      : { ...catalog, entryPacks: [], unlimited: [] }
                  )
                );
              }
              if (
                url.pathname === "/api/customer/passes/unlimited/start-dates"
              ) {
                startDateOrderIds.push(
                  url.searchParams.get("supersedeOrderId")
                );
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    today: "2026-12-01",
                    lastStartDate: "2026-12-01",
                    starts: {
                      "open-space": [],
                      "reserved-desk": ["2026-12-01"],
                      "reserved-desk-workstation": {
                        "2x27-qhd": [],
                        "2x32-qhd": [],
                        "2x27-4k": [],
                        "2x32-4k": [],
                      },
                    },
                  })
                );
              }
              if (url.pathname === "/api/customer/passes/purchases") {
                const web = yield* HttpClientRequest.toWeb(request);
                const body = yield* Effect.promise(() => web.json());
                if (
                  server === "earlier" &&
                  Option.isNone(
                    Schema.decodeUnknownOption(EarlierBeginPurchase)(body, {
                      onExcessProperty: "error",
                    })
                  )
                ) {
                  refusedOrderIds.push(body.orderId);
                  return HttpClientResponse.fromWeb(
                    request,
                    new Response(null, { status: 400 })
                  );
                }
                const payload = yield* Schema.decodeUnknownEffect(
                  BeginCustomerPassPurchase
                )(body);
                expect(payload.product).toEqual(
                  kind === "entry-pack"
                    ? offeredPack
                    : {
                        kind,
                        selection: {
                          tier: "reserved-desk",
                          startDate: "2026-12-01",
                        },
                      }
                );
                expect(payload.locale).toBe(language);
                expect(body).toMatchObject({
                  expectedBuyerAccountId: workspace.data.accountId,
                });
                beginCalls.push(payload);
                quote = {
                  orderId: payload.orderId,
                  product: payload.product,
                  payPath: "/pay",
                  statusPath: "/status",
                  validFrom: "2026-12-01",
                  lastUsableDate: "2027-05-31",
                  price: {
                    ...price(309000, "a"),
                    ...(payload.discountCodeOrderId && {
                      unappliedDiscountCode: {
                        code: "DEMO",
                        reason: "unavailable" as const,
                      },
                    }),
                  },
                  disclosure: {
                    documents: [
                      {
                        key: "terms-and-conditions",
                        hash: "terms",
                        path: "/terms",
                        hashAlgorithm: "sha256",
                      },
                      {
                        key: "operating-rules",
                        hash: "rules",
                        path: "/rules",
                        hashAlgorithm: "sha256",
                      },
                    ],
                  },
                };
                if (beginCalls.length === 1) {
                  yield* Effect.promise(() => finishBegin.promise);
                  return HttpClientResponse.fromWeb(request, Response.json({}));
                }
                if (kind === "entry-pack" && beginCalls.length === 2) {
                  return HttpClientResponse.fromWeb(
                    request,
                    Response.json(
                      {
                        _tag: "CustomerPassPurchaseRefused",
                        reason: "holder-unavailable",
                      },
                      { status: 409 }
                    )
                  );
                }
                if (kind === "unlimited" && beginCalls.length === 2) {
                  return HttpClientResponse.fromWeb(
                    request,
                    Response.json(
                      {
                        _tag: "CustomerPassPurchaseRefused",
                        reason: "holds-unavailable",
                        blockingDates: ["2026-12-01"],
                      },
                      { status: 409 }
                    )
                  );
                }
                if (kind === "unlimited" && beginCalls.length === 3) {
                  return HttpClientResponse.fromWeb(request, Response.json({}));
                }
                if (kind === "unlimited" && beginCalls.length === 4) {
                  yield* Effect.promise(() => finishAcceptedBegin.promise);
                }
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json(quote)
                );
              }
              if (
                url.pathname ===
                `/api/customer/passes/purchases/${quote?.orderId}/price`
              ) {
                expect(request.method).toBe("PATCH");
                const web = yield* HttpClientRequest.toWeb(request);
                const body = yield* Effect.promise(() => web.json());
                const update = yield* Schema.decodeUnknownEffect(
                  UpdateCustomerPassPurchasePrice
                )(body);
                codeUpdates.push(update);
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    status: "ready",
                    price: {
                      ...price(300000, "c"),
                      appliedDiscountCode: update.submittedCode,
                    },
                  })
                );
              }
              if (
                url.pathname ===
                `/api/customer/passes/purchases/${quote?.orderId}/payment`
              ) {
                const web = yield* HttpClientRequest.toWeb(request);
                const body = yield* Effect.promise(() => web.json());
                if (kind === "unlimited" && !replaced) {
                  replaced = true;
                  return HttpClientResponse.fromWeb(
                    request,
                    Response.json(
                      {
                        _tag: "CustomerPassPurchaseRefused",
                        reason: "holds-unavailable",
                        replacedByNewerPurchase: true,
                      },
                      { status: 409 }
                    )
                  );
                }
                submitCalls.push(
                  yield* Schema.decodeUnknownEffect(SubmitCustomerPassPurchase)(
                    body
                  )
                );
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json(
                    [
                      { status: "pricing_changed", price: price(310000, "b") },
                      {
                        status: "terms_changed",
                        disclosure: {
                          documents: quote?.disclosure.documents.map(
                            (document) => ({
                              ...document,
                              hash: `updated-${document.hash}`,
                            })
                          ),
                        },
                      },
                    ][submitCalls.length - 1] ?? {
                      status: "hosted",
                      redirectUrl: "https://example.test/fake-payment",
                      statusUrl: "/status",
                    }
                  )
                );
              }
              return yield* fallback.execute(request);
            }).pipe(Effect.orDie)
          )
        )
      ).pipe(Layer.provide(fakeWorkspaceHttpClient(workspace)));
      const customerApi = CustomerApi.Default.pipe(
        Layer.provide(
          nativeCustomerApiTransport({
            apiOrigin: fakeWorkspaceOrigin,
            readSessionCookie: Effect.succeed("deskohub.session_token=sample"),
          })
        ),
        Layer.provide(fixture)
      );
      const registry = makeCustomerDataRegistry(
        Layer.effectContext(
          Effect.gen(function* () {
            const base = yield* Layer.build(
              fakeCustomerDataLayer({ workspace, device: makeFakeDevice() })
            );
            const fixtureApi = yield* Layer.build(customerApi);
            return Context.add(
              base,
              CustomerApi,
              Context.get(fixtureApi, CustomerApi)
            );
          })
        )
      );
      expect(await settle(registry, accountAtom)).toMatchObject({
        _tag: "Success",
      });
      expect(await settle(registry, passCatalogAtom)).toMatchObject({
        _tag: "Success",
      });
      const renderCheckout = (fontScale = 1) =>
        render(
          <RegistryContext.Provider value={registry}>
            <RouteFocus.Provider value={routeFocused}>
              <TestWindowDimensions
                value={{ width: 360, height: 780, scale: 3, fontScale }}
              >
                <PassPurchaseScreen key={language} kind={kind} />
              </TestWindowDimensions>
            </RouteFocus.Provider>
          </RegistryContext.Provider>
        );
      await renderCheckout();
      await button("continue");
      expect(container().querySelector("#choice")?.textContent).toBe(
        "reserved-desk/10"
      );
      if (kind === "entry-pack") {
        const lastDate = addDays(addMonths(pragueToday(new Date()), 6), -1);
        expect(summaries.at(-1)).toMatchObject({
          title: m.pass_purchase_entry_pack_summary(
            {
              seat: m.pass_choose_reserved_desk({}, { locale: language }),
              entries: m.pass_purchase_entry_label(
                { count: "10" },
                { locale: language }
              ),
            },
            { locale: language }
          ),
          detail: m.pass_purchase_valid_until_date(
            {
              date: formatPragueDate(lastDate, language, {
                dateStyle: "medium",
              }),
            },
            { locale: language }
          ),
        });
        const summary = summaries.at(-1);
        assert(summary?.detail);
        await renderCheckout(2);
        expect(summaries.at(-1)).toBeUndefined();
        expect(container().textContent).toContain(summary.title);
        expect(container().textContent).toContain(summary.detail);
        expect(container().textContent).toContain(
          formatMoney(money(309000), language)
        );
        await renderCheckout();
      } else {
        expect(summaries.at(-1)).toBeDefined();
        await renderCheckout(2);
        expect(summaries.at(-1)).toBeUndefined();
        await renderCheckout();
      }
      await press("continue");
      await press("gift");
      await press("continue");
      expect(beginCalls).toHaveLength(1);

      routeFocused = false;
      await renderCheckout();
      await act(async () => {
        finishBegin.resolve();
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      routeFocused = true;
      await renderCheckout();
      expect((await button("continue")).disabled).toBe(false);

      // The order may exist. Both steps say so, and Continue repeats it as sent.
      const notice = () => container().querySelector("#notice")?.textContent;
      const unconfirmed = m.booking_checkout_unconfirmed(
        {},
        { locale: language }
      );
      await press("back");
      expect(notice()).toBe(unconfirmed);
      await press("continue");

      workspace.signedIn = false;
      await press("continue");
      expect(beginCalls).toHaveLength(1);
      workspace.signedIn = true;

      catalogAvailable = false;
      await act(async () => {
        registry.refresh(passCatalogAtom);
        expect(await settle(registry, passCatalogAtom)).toMatchObject({
          _tag: "Success",
          success: { entryPacks: [] },
        });
      });
      await press("continue");
      expect(beginCalls).toHaveLength(2);
      expect(beginCalls[0]).toEqual(beginCalls[1]);
      expect(notice()).toBeTruthy();
      expect(notice()).not.toBe(unconfirmed);
      catalogAvailable = true;
      await act(async () => {
        registry.refresh(passCatalogAtom);
        await settle(registry, passCatalogAtom);
      });

      if (kind === "entry-pack") {
        // The refusal asks for another recipient, and the form takes one.
        await press("gift");
        await press("continue");
        expect(beginCalls).toHaveLength(3);
        expect(beginCalls[2]?.orderId).not.toBe(beginCalls[1]?.orderId);
        expect(beginCalls[2]?.holderEmail).toBe(testEmailAddress("change"));
        expect(beginCalls[2]).not.toHaveProperty("supersedeOrderId");
      }

      if (kind === "unlimited") {
        await press("continue");
        await press("continue");
        expect(beginCalls).toHaveLength(3);
        expect(beginCalls[2]?.orderId).not.toBe(beginCalls[1]?.orderId);
        // The next order names the one that may have arrived, so the server
        // retires it.
        expect(beginCalls[2]?.supersedeOrderId).toBe(beginCalls[1]?.orderId);
        expect(notice()).toBe(unconfirmed);

        // This answer is lost too. Editing leaves that order for a new one.
        await press("gift");
        expect(notice()).toBeUndefined();
        await press("continue");
        expect(beginCalls).toHaveLength(4);
        expect(beginCalls[3]?.orderId).not.toBe(beginCalls[2]?.orderId);
        expect(beginCalls[3]?.supersedeOrderId).toBe(beginCalls[2]?.orderId);
        expect(beginCalls[3]?.holderEmail).toBe(testEmailAddress("change"));
        const accepted = beginCalls[3];
        if (!accepted) throw new Error("Expected the replacement purchase");

        routeFocused = false;
        await renderCheckout();
        await act(async () => {
          finishAcceptedBegin.resolve();
          await new Promise((resolve) => setTimeout(resolve, 30));
        });
        expect((await button("continue")).disabled).toBe(false);
        expect(startDateOrderIds).not.toContain(accepted.orderId);

        routeFocused = true;
        await renderCheckout();
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
        });
        expect(startDateOrderIds).toContain(accepted.orderId);
        await press("continue");
        expect(beginCalls).toHaveLength(5);
        expect(beginCalls[4]).toEqual(accepted);

        // Another device started a newer purchase: Pay says so, and Continue
        // starts again with a new order.
        await press("agreement");
        await press("continue");
        expect(notice()).toBe(
          m.pass_purchase_replaced({}, { locale: language })
        );
        await press("continue");
        expect(beginCalls).toHaveLength(6);
        expect(beginCalls[5]?.orderId).not.toBe(accepted.orderId);
      }

      expect((await button("continue")).disabled).toBe(true);
      await press("agreement");
      await press("apply-code");
      expect(codeUpdates).toEqual([
        {
          productKind: kind,
          displayedPriceFingerprint: "a".repeat(64),
          submittedCode: "DEMO",
        },
      ]);
      expect(notice()).toBeUndefined();

      // A change made from Pay hands the code to the new order. When it can't
      // apply there, Pay says so. A server that refuses the field still gets
      // the same order, and Pay keeps the code for another try.
      const withCode = beginCalls.at(-1);
      expect(withCode).not.toHaveProperty("discountCodeOrderId");
      await press("back");
      await press("gift");
      await press("continue");
      const changed = beginCalls.at(-1);
      assert(changed);
      expect(changed.orderId).not.toBe(withCode?.orderId);
      expect(changed.discountCodeOrderId).toBe(
        server === "current" ? withCode?.orderId : undefined
      );
      expect(refusedOrderIds).toEqual(
        server === "current" ? [] : [changed.orderId]
      );
      expect(notice()).toBe(
        server === "current"
          ? m.booking_checkout_code_unavailable({}, { locale: language })
          : m.booking_checkout_code_not_checked({}, { locale: language })
      );
      await press("apply-code");
      expect(notice()).toBeUndefined();
      expect((await button("continue")).disabled).toBe(true);
      await press("agreement");
      await press("continue");
      expect((await button("agreement")).getAttribute("aria-pressed")).toBe(
        "false"
      );
      expect((await button("continue")).disabled).toBe(true);
      expect(openHosted).toHaveBeenCalledTimes(0);

      await press("agreement");
      await press("continue");
      expect((await button("agreement")).getAttribute("aria-pressed")).toBe(
        "false"
      );
      expect((await button("continue")).disabled).toBe(true);
      expect(openHosted).toHaveBeenCalledTimes(0);

      await press("agreement");
      await press("continue");
      expect(
        submitCalls.map(
          ({ displayedPriceFingerprint }) => displayedPriceFingerprint
        )
      ).toEqual(["c".repeat(64), "b".repeat(64), "b".repeat(64)]);
      expect(submitCalls[2]).toMatchObject({
        accepted: true,
        acceptedDocuments: [
          { key: "terms-and-conditions", hash: "updated-terms" },
          { key: "operating-rules", hash: "updated-rules" },
        ],
        billing: {
          purpose: "business",
          invoice: "required",
          buyer: { legalName: "Synthetic Company", companyId: "01234567" },
        },
        returnTarget: "native-app",
      });
      const orderId = quote?.orderId;
      expect(openHosted).toHaveBeenCalledWith(
        "https://example.test/fake-payment",
        `deskohub://passes/purchases/${orderId}?after=payment`
      );
      expect(navigate).toHaveBeenCalledWith({
        pathname: "/passes/purchases/[orderId]",
        params: { orderId, after: "payment" },
      });
      await render(null);
      registry.dispose();
    }
  );
}
