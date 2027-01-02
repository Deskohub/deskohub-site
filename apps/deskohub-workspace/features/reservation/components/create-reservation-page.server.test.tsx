import { beforeEach, describe, expect, mock, test } from "bun:test";
import assert from "node:assert/strict";
import { testEmailAddress } from "@deskohub/test-email";
import { defaultReservationBillingSelection } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import type { PreloadedAdvertisedPrice } from "@deskohub/workspace-domain/features/checkout/advertised-price";
import type { PublicPriceListOffering } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import {
  getCoworkBookingPasses,
  noCoworkBookingPasses,
} from "@deskohub/workspace-domain/features/cowork/cowork-entry-packs";
import { getCoworkDateAdvertisedPriceRequests } from "@deskohub/workspace-domain/features/reservation/cowork-advertised-price";
import type { NormalizedCoworkReservationOrder } from "@deskohub/workspace-domain/features/reservation/cowork-reservation.i18n";
import { normalizedCoworkReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import type {
  CustomerLastReservationForKind,
  ReservationCheckoutAccount,
} from "@deskohub/workspace-domain/features/reservation/reservation-existing-customer";
import { normalizedTableReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/table-reservation";
import { Deferred, Effect, Predicate, Schema } from "effect";
import { isValidElement, type ReactNode } from "react";
import { makeOfficePayRouteFixture } from "@/features/checkout/backend/checkout/office-pay-route.test-utils";
import { checkoutSessionIdSchema } from "@/features/checkout/checkout-identifiers";
import { buildCoworkReservationQuote } from "@/features/checkout/reservation-quote-cowork";
import { buildTableReservationQuote } from "@/features/checkout/reservation-quote-table";
import type { CoworkCustomerPasses } from "@/features/cowork/backend/cowork-customer-passes";
import { canonicalPromotionCodeSchema } from "@/features/discounts/contracts";
import type { Locale } from "@/features/i18n";
import { OfficeReleaseGate } from "@/features/office/backend/office-release-gate";
import { orderIdSchema } from "@/features/order";
import type { HeldEntryPack } from "@/features/passes/backend/held-entry-packs";
import { recordReservationPagePreloads } from "@/features/reservation/backend/reservation-page-preloads.service.mock";
import type { PreloadedWorkspaceAvailability } from "@/features/reservation/workspace-availability";
import { getOfficeAvailabilityQuery } from "@/features/reservation/workspace-availability";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
import { CurrentWorkspaceRequestHeaders } from "@/shared/backend/workspace-request-context";
import {
  renderComponentElement,
  requireElement,
} from "@/shared/testing/route-element.test-utils";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import { getSearchParam, type SearchParamsRecord } from "@/shared/utils";
import {
  instantStringSchema,
  plainDateStringSchema,
} from "@/shared/utils/temporal";
import type {
  ReservationPageForm,
  ReservationPageRestoration,
} from "./create-reservation-page.server";

const testEmailAddressForAda = testEmailAddress("ada");

const nextServer = await import("next/server");
const nextNavigation = await import("next/navigation");

mock.module("server-only", () => ({}));
mock.module("next/root-params", () => ({
  locale: () => Promise.resolve("en-US"),
}));
mock.module("next/server", () => ({
  ...nextServer,
  connection: () => Promise.resolve(),
}));
mock.module("next/navigation", () => ({
  ...nextNavigation,
  redirect: (url: string) => {
    throw new Error(`redirect to ${url}`);
  },
}));

const draftCookies = new Map<string, string>();
mock.module("@/shared/backend/utils/request-cookies", () => ({
  getRequestCookies: Effect.succeed({
    get: (name: string) =>
      draftCookies.has(name) ? { value: draftCookies.get(name) } : undefined,
  }),
}));

// Office reservations are released unless a test closes the gate.
let officePageEnabled = true;
const isOfficePageEnabled = mock(() => Promise.resolve(officePageEnabled));
const officeFeatureFlag = await import(
  "@/features/office/backend/office-release-gate.server"
);
mock.module("@/features/office/backend/office-release-gate.server", () => ({
  ...officeFeatureFlag,
  isOfficePageEnabled,
  OfficeReleaseGateRequest: OfficeReleaseGate.fromEvaluation(
    Effect.promise(isOfficePageEnabled)
  ),
}));
mock.module(
  "@/features/public-pages/backend/team-table-public-release.server",
  () => ({
    TeamTableReleaseGateRequest: TeamTableReleaseGate.fromDecision(true),
    isTeamTablePageOpenAfterConnection: () => Promise.resolve(teamTableOpen),
  })
);
let teamTableOpen = false;
// The Cowork page offers the Team Tables its inventory preload reads.
let teamTableCapacities: ReadonlyArray<number> | null = null;
mock.module(
  "@/features/team-table/backend/team-table-capacity-preload.server",
  () => ({
    preloadTeamTableSeatCapacities: () => Promise.resolve(teamTableCapacities),
  })
);
beforeEach(() => {
  officePageEnabled = true;
  draftCookies.clear();
});

const loadReservationCheckoutAccount = mock(
  (_kind: string): Promise<unknown> => Promise.resolve({ status: "signed-out" })
);
const existingCustomer = await import(
  "@/features/reservation/backend/reservation-existing-customer.server"
);
mock.module(
  "@/features/reservation/backend/reservation-existing-customer.server",
  () => ({ ...existingCustomer, loadReservationCheckoutAccount })
);
let coworkPassesOpen = false;
const passesReleaseGate = await import(
  "@/features/passes/backend/cowork-passes-release-gate.server"
);
const overnightReleaseGate = await import(
  "@/features/reservation/backend/overnight-stay-release-gate.server"
);
mock.module(
  "@/features/reservation/backend/overnight-stay-release-gate.server",
  () => ({
    ...overnightReleaseGate,
    isOvernightStayOfferedAfterConnection: () => Promise.resolve(false),
  })
);
mock.module(
  "@/features/passes/backend/cowork-passes-release-gate.server",
  () => ({
    ...passesReleaseGate,
    isCoworkPassesPageOpenAfterConnection: () =>
      Promise.resolve(coworkPassesOpen),
  })
);

// The Cowork page serves what its pass loader reads, or its fallback.
let coworkCustomerPasses: Effect.Effect<CoworkCustomerPasses, Error> =
  Effect.succeed({
    bookingPasses: noCoworkBookingPasses,
    passPurchaseOffered: true,
  });
const coworkCustomerPassReads = await import(
  "@/features/cowork/backend/cowork-customer-passes"
);
mock.module("@/features/cowork/backend/cowork-customer-passes", () => ({
  ...coworkCustomerPassReads,
  loadCoworkCustomerPasses: () => coworkCustomerPasses,
}));

const payStateBookedAt = instantStringSchema.make("2026-06-01T09:58:00.000Z");

const officeCheckout = makeOfficePayRouteFixture();
const checkoutView = await import(
  "@/features/checkout/backend/checkout/pay-state-checkout-view"
);
mock.module(
  "@/features/checkout/backend/checkout/pay-state-checkout-view",
  () => ({
    ...checkoutView,
    checkoutPeopleSelectionForVisitorServices: officeCheckout.services,
  })
);

const { createReservationPage } = await import(
  "./create-reservation-page.server"
);
const {
  checkoutContactReturnState,
  checkoutPeopleSelectionCookieName,
  sealCheckoutPeopleSelection,
} = await import(
  "@/features/reservation/backend/checkout-contact-return-state"
);
const { checkoutContactQueryParam } = await import(
  "@deskohub/workspace-domain/features/reservation/reservation-checkout-contact"
);

const checkoutAccount = {
  status: "linked",
  customer: {
    contact: {
      name: "Ada Lovelace",
      email: testEmailAddressForAda,
      phone: "+420 777 777 777",
    },
    hasMarketingConsent: false,
  },
};

type FakeValues = {
  readonly email: string;
  readonly name: string;
  readonly phone: string;
  readonly selection: string;
};

const restoredValues: FakeValues = {
  email: testEmailAddressForAda,
  name: "Ada Lovelace",
  phone: "+420777777777",
  selection: "restored",
};

/**
 * A family whose selection is one `selection` link parameter and whose
 * restore outcome a test picks.
 */
const createFakeFamily = (
  restoration: ReservationPageRestoration<FakeValues>["kind"] = "restored"
) => ({
  fallback: mock((_locale: string): ReactNode => "loading reservation form"),
  kind: "cowork" as const,
  loadPageData: async () => undefined,
  pathname: "/reservation/cowork" as const,
  prefillsContact: true,
  restore: mock(
    (
      _reservation: NormalizedCoworkReservationOrder,
      searchParams: SearchParamsRecord,
      _scope: { readonly locale: string; readonly today: string }
    ): ReservationPageRestoration<FakeValues> => {
      if (restoration === "ended") return { kind: "ended" };
      if (restoration === "replaced") {
        return { kind: "replaced", content: "offer replaced" };
      }
      return {
        kind: "restored",
        values: {
          ...restoredValues,
          selection:
            getSearchParam(searchParams, "selection") ??
            restoredValues.selection,
        },
      };
    }
  ),
  read: mock(
    (
      searchParams: SearchParamsRecord,
      _scope: {
        readonly lastReservation:
          | CustomerLastReservationForKind<"cowork">
          | undefined;
        readonly today: string;
      }
    ) =>
      Effect.succeed<FakeValues>({
        email: getSearchParam(searchParams, "email") ?? "",
        name: getSearchParam(searchParams, "name") ?? "",
        phone: getSearchParam(searchParams, "phone") ?? "",
        selection: getSearchParam(searchParams, "selection") ?? "default",
      })
  ),
  preload: mock(
    (
      values: FakeValues,
      { locale, today }: { readonly locale: Locale; readonly today: string }
    ) => ({
      advertisedPrices: getCoworkDateAdvertisedPriceRequests({
        date: values.selection === "default" ? today : "2099-08-01",
        locale,
      }),
      availability: [getOfficeAvailabilityQuery(today)],
    })
  ),
  offeringPrices: mock(
    (
      _values: FakeValues,
      _scope: { readonly locale: Locale; readonly today: string }
    ): ReadonlyArray<AdvertisedPriceRequest> => []
  ),
  offerings: mock(
    (
      _values: FakeValues,
      _advertisedPrices: ReadonlyArray<PreloadedAdvertisedPrice>
    ): ReadonlyArray<PublicPriceListOffering> => []
  ),
  renderForm: mock(
    (form: ReservationPageForm<number | undefined, FakeValues>): ReactNode =>
      `form ${form.initialValues.selection}`
  ),
});

/** A family without preloads, for pages that run the live preloads. */
const createPreloadFreeFamily = () => ({
  ...createFakeFamily(),
  preload: () => ({ advertisedPrices: [], availability: [] }),
});

/** Renders the request-bound content the page shell suspends on. */
const renderContent = async (page: ReactNode) => {
  const { props } = requireElement(page);
  assert(Predicate.hasProperty(props, "children"));
  const { children } = props;
  assert(Predicate.isObject(children) && isValidElement(children));
  return renderComponentElement(children);
};

test("preserves a signed-out Entry pack link as the sign-in return path", async () => {
  const { coworkReservationPage } = await import(
    "@/features/cowork/components/cowork-reservation-page"
  );
  coworkPassesOpen = true;
  try {
    loadReservationCheckoutAccount.mockImplementationOnce(() =>
      Promise.resolve({ status: "signed-out" })
    );
    const page = await coworkReservationPage.Page({
      searchParams: Promise.resolve({
        pass: "synthetic-pass",
        date: "2099-07-30",
      }),
    });
    const returnTo =
      "/en-US/reservation/cowork?pass=synthetic-pass&date=2099-07-30";
    await expect(renderContent(page)).rejects.toThrow(
      `redirect to /en-US/auth/sign-in?${new URLSearchParams({ returnTo })}`
    );
  } finally {
    coworkPassesOpen = false;
  }
});

test("returns to the selection with verified contact before continuing a linked booking", async () => {
  const { coworkReservationPage } = await import(
    "@/features/cowork/components/cowork-reservation-page"
  );
  const checkoutContact = await Effect.runPromise(
    checkoutContactReturnState
      .seal(
        {
          name: "Ada Lovelace",
          email: testEmailAddressForAda,
          phone: "+420777777777",
          billing: { purpose: "personal", invoice: "none" },
          marketingConsent: false,
        },
        "en-US"
      )
      .pipe(Effect.provide(TestSealedStateKeys))
  );
  coworkPassesOpen = true;
  try {
    loadReservationCheckoutAccount.mockImplementationOnce(() =>
      Promise.resolve({
        status: "profile-missing",
        email: testEmailAddressForAda,
      })
    );
    const searchParams = {
      pass: "synthetic-pass",
      [checkoutContactQueryParam]: checkoutContact,
    };
    const page = await coworkReservationPage.Page({
      searchParams: Promise.resolve({ ...searchParams, step: "contact" }),
    });
    await expect(renderContent(page)).rejects.toThrow(
      `redirect to /en-US/reservation/cowork?${new URLSearchParams(searchParams)}`
    );
  } finally {
    coworkPassesOpen = false;
  }
});

describe("the Cowork page's pass offers", () => {
  const heldEntryPack = {
    id: orderIdSchema.make("b53b3c15-9799-45d2-95b5-20f3ef69f3d2"),
    tier: "open-space",
    entryCount: 5,
    entriesLeft: 3,
    status: "active",
    paidAt: Temporal.Instant.from("2099-07-09T12:00:00Z"),
    validFrom: plainDateStringSchema.make("2099-07-09"),
    validUntil: plainDateStringSchema.make("2099-09-09"),
    claimedDates: [],
    bookedDates: [],
    reservedEntryDates: {},
    giftIssuedAt: null,
    giftClaimedAt: null,
    giftPaymentIsUsable: true,
  } satisfies HeldEntryPack;
  const bookingPasses = getCoworkBookingPasses([heldEntryPack], "2099-07-30");

  /** The props the page hands the Cowork form. */
  const renderCoworkFormProps = async () => {
    const { coworkReservationPage } = await import(
      "@/features/cowork/components/cowork-reservation-page"
    );
    coworkPassesOpen = true;
    try {
      const page = await coworkReservationPage.Page({
        searchParams: Promise.resolve({}),
      });
      const { props } = requireElement(await renderContent(page));
      assert(Predicate.hasProperty(props, "children"));
      const children = [props.children].flat();
      for (const child of children) {
        if (
          Predicate.isObject(child) &&
          isValidElement(child) &&
          Predicate.hasProperty(child.props, "passPurchaseOffered") &&
          Predicate.hasProperty(child.props, "bookingPasses")
        ) {
          return child.props;
        }
      }
      throw new Error("Expected the Cowork form");
    } finally {
      coworkPassesOpen = false;
    }
  };

  test.each([
    [
      "offers passes to buy beside the Entry packs the loader reads",
      Effect.succeed({ bookingPasses, passPurchaseOffered: true }),
      { bookingPasses, passPurchaseOffered: true },
    ],
    [
      "withholds passes to buy from an Unlimited holder and keeps their Entry pack",
      Effect.succeed({ bookingPasses, passPurchaseOffered: false }),
      { bookingPasses, passPurchaseOffered: false },
    ],
    [
      "withholds every pass when the loader fails",
      Effect.fail(new Error("synthetic pass read failure")),
      { bookingPasses: noCoworkBookingPasses, passPurchaseOffered: false },
    ],
  ])("%s", async (_, loaded, expected) => {
    coworkCustomerPasses = loaded;
    try {
      expect(await renderCoworkFormProps()).toMatchObject(expected);
    } finally {
      coworkCustomerPasses = Effect.succeed({
        bookingPasses: noCoworkBookingPasses,
        passPurchaseOffered: true,
      });
    }
  });
});

describe("the Cowork page's Team Table offer", () => {
  /** The Team Table offer the page hands the Cowork form. */
  const renderTeamTableOffer = async () => {
    const { coworkReservationPage } = await import(
      "@/features/cowork/components/cowork-reservation-page"
    );
    const page = await coworkReservationPage.Page({
      searchParams: Promise.resolve({}),
    });
    const { props } = requireElement(await renderContent(page));
    assert(Predicate.hasProperty(props, "children"));
    for (const child of [props.children].flat()) {
      if (
        Predicate.isObject(child) &&
        isValidElement(child) &&
        Predicate.hasProperty(child.props, "bookingPasses")
      ) {
        return Predicate.hasProperty(child.props, "teamTableOffer")
          ? child.props.teamTableOffer
          : undefined;
      }
    }
    throw new Error("Expected the Cowork form");
  };

  test.each([
    ["offers the Team Tables the inventory reads", true, [4, 2], true],
    ["withholds the offer while Team Tables are closed", false, [4, 2], false],
    [
      "withholds the offer when the inventory is unavailable",
      true,
      null,
      false,
    ],
  ] as const)("%s", async (_, open, capacities, offered) => {
    teamTableOpen = open;
    teamTableCapacities = capacities;
    try {
      const offer = await renderTeamTableOffer();
      expect(offer !== undefined).toBe(offered);
    } finally {
      teamTableOpen = false;
      teamTableCapacities = null;
    }
  });
});

/** Fails a deadlocked load quickly instead of at the test timeout. */
const withinOneSecond = <Value,>(promise: Promise<Value>) =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Timed out")), 1000)
    ),
  ]);

const createDeferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};

const { buildSignedPayState, sealPayState } = await import(
  "@/features/checkout/backend/checkout/pay-state"
);

const signedCoworkReservation = Schema.decodeUnknownSync(
  normalizedCoworkReservationOrderSchema
)({
  kind: "cowork",
  entryTier: "basic",
  date: "2099-06-20",
  coffee: false,
  name: "Ada Lovelace",
  email: testEmailAddressForAda,
  phone: "+420777000111",
});

/** A sealed Pay state for the signed cowork reservation. */
const sealCoworkPayState = (requestedDiscountCode?: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const quote = yield* buildCoworkReservationQuote({
        kind: "cowork",
        entryTier: signedCoworkReservation.entryTier,
        date: signedCoworkReservation.date,
        coffee: signedCoworkReservation.coffee,
      });
      const state = yield* buildSignedPayState({
        locale: "en-US",
        reservation: signedCoworkReservation,
        quote,
        orderId: "reservation-id",
        bookedAt: payStateBookedAt,
        holdExpiresAt: instantStringSchema.make("2099-06-01T10:08:00.000Z"),
        checkoutSessionId: "session-id",
        ...(requestedDiscountCode && {
          requestedDiscountCode: Schema.decodeUnknownSync(
            canonicalPromotionCodeSchema
          )(requestedDiscountCode),
        }),
      });
      return yield* sealPayState(state);
    }).pipe(Effect.provide(TestSealedStateKeys))
  );

test("renders the reservation shell before request-bound content resolves", async () => {
  const family = createFakeFamily();
  const searchParams = new Promise<Record<string, string>>(() => undefined);
  const pageDefinition = createReservationPage(family);

  const page = await pageDefinition.Page({
    searchParams,
  });

  expect(family.renderForm).not.toHaveBeenCalled();
  expect(family.fallback).toHaveBeenCalledWith("en-US");
  expect(isValidElement(page)).toBe(true);

  const pageProps = requireElement(page).props;

  expect(pageProps).toMatchObject({
    fallback: "loading reservation form",
    locale: "en-US",
  });
  assert(Predicate.hasProperty(pageProps, "children"));
  expect(
    Predicate.isObject(pageProps.children) && isValidElement(pageProps.children)
  ).toBe(true);
});

test("gates a page by its registry release gate inside its content, keeping the shell static", async () => {
  officePageEnabled = false;
  isOfficePageEnabled.mockClear();
  const family = {
    ...createFakeFamily(),
    kind: "office" as const,
    pathname: "/reservation/office" as const,
  };
  const pageDefinition = createReservationPage(family);

  const page = await pageDefinition.Page({
    searchParams: Promise.resolve({}),
  });

  expect(isOfficePageEnabled).not.toHaveBeenCalled();
  expect(family.fallback).toHaveBeenCalledWith("en-US");

  await expect(renderContent(page)).rejects.toThrow(
    "NEXT_HTTP_ERROR_FALLBACK;404"
  );
  await expect(pageDefinition.generateMetadata()).rejects.toThrow(
    "NEXT_HTTP_ERROR_FALLBACK;404"
  );
  expect(isOfficePageEnabled).toHaveBeenCalledTimes(2);
  expect(family.renderForm).not.toHaveBeenCalled();
});

test("prefers the signed requested discount code over a fresh public query code", async () => {
  const { loadRestoredReservation } = await import(
    "./create-reservation-page.server"
  );
  const token = await sealCoworkPayState("CAMPAIGN10");
  const restored = await Effect.runPromise(
    loadRestoredReservation(token, "en-US", "cowork")
  );

  expect(restored).toMatchObject({
    submittedCode: "CAMPAIGN10",
    replacementToken: token,
  });
});

test("keeps a restored checkout's discount intent, even none, over the query code", async () => {
  const family = createPreloadFreeFamily();
  const page = createReservationPage(family);
  const token = await sealCoworkPayState();

  await renderContent(
    await page.Page({
      searchParams: Promise.resolve({
        discountCode: "summer10",
        payState: token,
        selection: "edited",
      }),
    })
  );
  await renderContent(
    await page.Page({
      searchParams: Promise.resolve({ discountCode: "summer10" }),
    })
  );

  const [restoredForm, freshForm] = family.renderForm.mock.calls.map(
    ([form]) => form
  );
  expect(family.restore.mock.calls[0]?.[0]).toEqual(signedCoworkReservation);
  expect(restoredForm).toMatchObject({
    checkoutSessionId: "session-id",
    initialValues: { selection: "edited" },
    replacementToken: token,
    submittedCode: undefined,
  });
  expect(freshForm).toMatchObject({
    checkoutSessionId: undefined,
    replacementToken: undefined,
    submittedCode: "SUMMER10",
  });
});

test("loads the checkout account and the page data concurrently", async () => {
  const customerStarted = createDeferred();
  const pageDataStarted = createDeferred();
  // Each load waits for the other to start, so a sequential render times out.
  loadReservationCheckoutAccount.mockImplementationOnce(async () => {
    customerStarted.resolve();
    await pageDataStarted.promise;
    return checkoutAccount;
  });
  const loadPageData = mock(async () => {
    pageDataStarted.resolve();
    await customerStarted.promise;
    return 5;
  });
  const family = {
    ...createPreloadFreeFamily(),
    kind: "office" as const,
    loadPageData,
    pathname: "/reservation/office" as const,
  };
  const pageDefinition = createReservationPage(family);

  await withinOneSecond(
    renderContent(
      await pageDefinition.Page({ searchParams: Promise.resolve({}) })
    )
  );

  expect(loadReservationCheckoutAccount).toHaveBeenCalledWith("office");
  expect(family.renderForm).toHaveBeenCalledWith(
    expect.objectContaining({
      checkoutCustomer: expect.objectContaining({ status: "linked" }),
      locale: "en-US",
      pageData: 5,
    })
  );
});

test("reopens the contact details sealed into a sign-in's return path", async () => {
  const contact = {
    name: "Ada Lovelace",
    email: testEmailAddressForAda,
    phone: "+420777777777",
    billing: { purpose: "personal", invoice: "none" },
    marketingConsent: true,
  } as const;
  const sealUnder = (locale: Locale, phone: string) =>
    Effect.runPromise(
      checkoutContactReturnState
        .seal({ ...contact, phone }, locale)
        .pipe(Effect.provide(TestSealedStateKeys))
    );
  const token = await sealUnder("en-US", contact.phone);
  // Typed on a de-DE page, then reopened on this en-US one, which reads a
  // national number as a Czech one.
  const germanToken = await sealUnder("de-DE", "0151 23456789");
  const family = createPreloadFreeFamily();
  const pageDefinition = createReservationPage(family);

  for (const [query, expected] of [
    [{ [checkoutContactQueryParam]: token }, contact],
    [
      { [checkoutContactQueryParam]: germanToken },
      { ...contact, phone: "+49 1512 3456789" },
    ],
    [{ [checkoutContactQueryParam]: "not-a-sealed-contact" }, { name: "" }],
    [{}, { name: "" }],
  ] as const) {
    family.renderForm.mockClear();
    await renderContent(
      await pageDefinition.Page({ searchParams: Promise.resolve(query) })
    );
    expect(family.renderForm.mock.calls[0]?.[0]).toMatchObject({
      initialValues: expected,
    });
  }
});

test("reopens attendee selection for a verified three-seat office return issued before attendee drafts", async () => {
  const contact = {
    name: "Ada Lovelace",
    email: testEmailAddressForAda,
    phone: "+420777777777",
    billing: { purpose: "personal", invoice: "none" },
    marketingConsent: false,
  } as const;
  const token = await Effect.runPromise(
    checkoutContactReturnState
      .seal(contact, "en-US")
      .pipe(Effect.provide(TestSealedStateKeys))
  );
  const family = {
    ...createPreloadFreeFamily(),
    kind: "office" as const,
    pathname: "/reservation/office" as const,
  };
  const pageDefinition = createReservationPage(family);
  const verifiedAccount = {
    status: "profile-missing",
    email: contact.email,
  } as const;
  const query = {
    [checkoutContactQueryParam]: token,
    startsOn: "2026-11-19",
    seats: "3",
  };

  loadReservationCheckoutAccount.mockResolvedValueOnce(verifiedAccount);
  const contactStep = await pageDefinition.Page({
    searchParams: Promise.resolve({ ...query, step: "contact" }),
  });
  const redirectPath = await renderContent(contactStep).then(
    () => undefined,
    (error: Error) => error.message.replace(/^redirect to /, "")
  );
  if (!redirectPath) throw new Error("Expected to reopen attendee selection");
  const returnLocation = new URL(redirectPath, "https://deskohub.test");
  expect(returnLocation.pathname).toBe("/en-US/reservation/office");
  expect(returnLocation.searchParams.has("step")).toBe(false);
  expect(returnLocation.searchParams.get("seats")).toBe("3");
  expect(
    returnLocation.searchParams.get(checkoutContactQueryParam) === token
  ).toBe(true);

  loadReservationCheckoutAccount.mockResolvedValueOnce(verifiedAccount);
  await renderContent(
    await pageDefinition.Page({ searchParams: Promise.resolve(query) })
  );
  expect(family.renderForm).toHaveBeenCalledTimes(1);
  expect(family.renderForm).toHaveBeenCalledWith(
    expect.objectContaining({
      initialValues: expect.objectContaining(contact),
      checkoutCustomer: expect.objectContaining({
        status: "profile-missing",
        continuesCheckout: false,
      }),
      checkoutPeopleSelection: undefined,
    })
  );
});

test("restores office attendees only for the verified contact and its originating browser", async () => {
  const contact = {
    name: "Ada Lovelace",
    email: testEmailAddressForAda,
    phone: "+420777777777",
    billing: { purpose: "personal", invoice: "none" },
    marketingConsent: false,
  } as const;
  const officeSelection = {
    kind: "people",
    people: {
      contactAttends: false,
      invitees: [testEmailAddress("guest-one"), testEmailAddress("guest-two")],
    },
  } as const;
  const id = crypto.randomUUID();
  const token = await Effect.runPromise(
    checkoutContactReturnState
      .seal(contact, "en-US", id)
      .pipe(Effect.provide(TestSealedStateKeys))
  );
  const cookie = await Effect.runPromise(
    sealCheckoutPeopleSelection({ id, selection: officeSelection }).pipe(
      Effect.provide(TestSealedStateKeys)
    )
  );
  const cookieName = checkoutPeopleSelectionCookieName(id);
  draftCookies.set(cookieName, cookie);
  const family = {
    ...createPreloadFreeFamily(),
    kind: "office" as const,
    pathname: "/reservation/office" as const,
  };
  const pageDefinition = createReservationPage(family);
  const renderReturn = async () =>
    renderContent(
      await pageDefinition.Page({
        searchParams: Promise.resolve({
          [checkoutContactQueryParam]: token,
          startsOn: "2026-11-19",
          step: "contact",
        }),
      })
    );

  loadReservationCheckoutAccount.mockResolvedValueOnce({
    status: "profile-missing",
    email: contact.email,
  });
  await renderReturn();
  expect(family.renderForm).toHaveBeenCalledWith(
    expect.objectContaining({
      checkoutCustomer: expect.objectContaining({ continuesCheckout: true }),
      checkoutPeopleSelection: officeSelection,
    })
  );

  loadReservationCheckoutAccount.mockResolvedValueOnce({
    status: "profile-missing",
    email: testEmailAddress("someone-else"),
  });
  await expect(renderReturn()).rejects.toThrow(
    "redirect to /en-US/reservation/office?startsOn=2026-11-19"
  );
  draftCookies.delete(cookieName);
  loadReservationCheckoutAccount.mockResolvedValueOnce({
    status: "profile-missing",
    email: contact.email,
  });
  await expect(renderReturn()).rejects.toThrow(
    "redirect to /en-US/reservation/office?startsOn=2026-11-19"
  );
  expect(family.renderForm).toHaveBeenCalledTimes(1);
});

test("keeps a verified hold's price only as long as its family says so", async () => {
  type HeldPrice = { readonly seats: number };
  const holdPrice = mock(
    ({
      payState,
    }: {
      readonly payState: {
        readonly reservation: { readonly seats: number };
      };
    }): HeldPrice | undefined => ({ seats: payState.reservation.seats })
  );
  const renderForm = mock(
    (_form: ReservationPageForm<undefined, FakeValues, HeldPrice>): ReactNode =>
      "office form"
  );
  const page = createReservationPage({
    ...createPreloadFreeFamily(),
    kind: "office" as const,
    pathname: "/reservation/office" as const,
    holdPrice,
    renderForm,
  });
  const token = await officeCheckout.seal("en-US");
  const renderEdit = async () => {
    await renderContent(
      await page.Page({ searchParams: Promise.resolve({ payState: token }) })
    );
    return renderForm.mock.calls.at(-1)?.[0].heldPrice;
  };

  expect(await renderEdit()).toEqual({
    seats: officeCheckout.reservation.seats,
  });
  holdPrice.mockReturnValueOnce(undefined);
  expect(await renderEdit()).toBeUndefined();
});

test("restores the office people from Pay for its author only", async () => {
  const family = {
    ...createPreloadFreeFamily(),
    kind: "office" as const,
    pathname: "/reservation/office" as const,
    restore: () => ({
      kind: "restored" as const,
      values: {
        ...restoredValues,
        name: officeCheckout.reservation.name,
        email: officeCheckout.reservation.email,
      },
    }),
  };
  const page = createReservationPage(family);
  const token = await officeCheckout.seal("en-US");
  const renderEdit = async () =>
    renderContent(
      await page.Page({ searchParams: Promise.resolve({ payState: token }) })
    );

  await renderEdit();
  expect(family.renderForm.mock.calls.at(-1)?.[0]).toMatchObject({
    initialValues: { name: officeCheckout.reservation.name },
    checkoutPeopleSelection: {
      kind: "people",
      people: { contactAttends: true, invitees: [officeCheckout.inviteeEmail] },
    },
  });

  officeCheckout.signInAsAnotherAccount();
  await renderEdit();
  expect(
    family.renderForm.mock.calls.at(-1)?.[0].checkoutPeopleSelection
  ).toBeUndefined();
});

test("starts a clean Team Table booking before an unverified Pay edit can carry its draft into sign-in", async () => {
  const reservation = normalizedTableReservationOrderSchema.make({
    kind: "table",
    seats: 6,
    startsAt: "2099-06-20T07:00:00Z",
    endsAt: "2099-06-20T08:00:00Z",
    name: "Ada Lovelace",
    email: testEmailAddressForAda,
    phone: "+420777000111",
    billing: defaultReservationBillingSelection,
  });
  const token = await Effect.runPromise(
    Effect.gen(function* () {
      const quote = yield* buildTableReservationQuote(reservation);
      const state = yield* buildSignedPayState({
        locale: "en-US",
        reservation,
        quote,
        orderId: "unverified-table-order",
        bookedAt: payStateBookedAt,
        holdExpiresAt: instantStringSchema.make("2099-06-01T10:08:00Z"),
        checkoutSessionId: "table-session",
      });
      return yield* sealPayState(state);
    }).pipe(Effect.provide(TestSealedStateKeys))
  );
  const family = {
    ...createPreloadFreeFamily(),
    kind: "table" as const,
    pathname: "/reservation/table" as const,
  };
  const definition = createReservationPage(family);
  const page = await definition.Page({
    searchParams: Promise.resolve({
      payState: token,
      contact: "unverified-contact",
      step: "contact",
      seats: "4",
    }),
  });

  await expect(renderContent(page)).rejects.toThrow(
    "redirect to /en-US/reservation/table?seats=4"
  );
  expect(family.renderForm).not.toHaveBeenCalled();
});

describe("the reservation page recipe", () => {
  const lastReservation = {
    kind: "cowork",
    entryTier: "open-space",
    coffee: true,
  } as const satisfies CustomerLastReservationForKind<"cowork">;
  const linkedAccount: ReservationCheckoutAccount<"cowork"> = {
    status: "linked",
    customer: { ...checkoutAccount.customer, lastReservation },
  };
  const restoredReservation = {
    checkoutSessionId: checkoutSessionIdSchema.make("session-id"),
    replacementToken: "signed-pay-state",
    reservation: signedCoworkReservation,
  };

  const loadContent = async (
    family: ReturnType<typeof createFakeFamily>,
    request: {
      readonly headers?: Headers;
      readonly checkoutAccount?: ReservationCheckoutAccount<"cowork">;
      readonly restoredReservation?: typeof restoredReservation;
      readonly searchParams?: SearchParamsRecord;
    },
    preloads = recordReservationPagePreloads()
  ) => {
    const content = await Effect.runPromise(
      createReservationPage(family)
        .loadContent({
          checkoutAccount: request.checkoutAccount ?? { status: "signed-out" },
          locale: "en-US",
          pageData: undefined,
          restoredReservation: request.restoredReservation,
          searchParams: request.searchParams ?? {},
        })
        .pipe(
          Effect.provide(preloads.layer),
          Effect.provideService(CurrentWorkspaceRequestHeaders, request.headers)
        )
    );
    return { content, preloads };
  };

  const loadForm = async (...input: Parameters<typeof loadContent>) => {
    const { content, preloads } = await loadContent(...input);
    if (content.kind !== "form") throw new Error("Expected the form");
    return { ...content, preloads };
  };

  test("reopens the family's restored selection with the URL beside its token", async () => {
    const family = createFakeFamily("restored");
    const searchParams = { payState: "signed-pay-state", selection: "edited" };

    const { form, preloads } = await loadForm(family, {
      restoredReservation,
      searchParams,
    });

    expect(family.restore).toHaveBeenCalledWith(
      signedCoworkReservation,
      searchParams,
      expect.objectContaining({ locale: "en-US", today: expect.any(String) })
    );
    expect(family.read).not.toHaveBeenCalled();
    expect(form).toMatchObject({
      checkoutSessionId: "session-id",
      initialValues: { ...restoredValues, selection: "edited" },
      replacementToken: "signed-pay-state",
    });
    expect(preloads.availabilityPreloads[0]?.replacementToken).toBe(
      "signed-pay-state"
    );
  });

  test("opens an ended reservation as an empty link that continues its checkout", async () => {
    const family = createFakeFamily("ended");

    const { form } = await loadForm(family, {
      checkoutAccount: linkedAccount,
      restoredReservation,
      searchParams: {
        customer: "contact",
        name: "Query Override",
        payState: "signed-pay-state",
        selection: "from-query",
      },
    });

    expect(family.read).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ lastReservation })
    );
    expect(form).toMatchObject({
      checkoutCustomer: {
        status: "linked",
        existingCustomer: { initialMode: "account" },
      },
      checkoutSessionId: "session-id",
      initialValues: { selection: "default" },
      replacementToken: "signed-pay-state",
    });
  });

  test("shows the family's replacement for an offer that no longer exists, preloading nothing", async () => {
    const family = createFakeFamily("replaced");

    const { content, preloads } = await loadContent(family, {
      restoredReservation,
    });

    expect(content).toEqual({ kind: "replaced", content: "offer replaced" });
    expect(family.read).not.toHaveBeenCalled();
    expect(preloads.advertisedPriceRequests).toHaveLength(0);
    expect(preloads.availabilityPreloads).toHaveLength(0);
  });

  test("lets a link's contact choose the contact step only where the family prefills it", async () => {
    const initialMode = async (
      prefillsContact: boolean,
      searchParams: SearchParamsRecord
    ) => {
      const { form } = await loadForm(
        { ...createFakeFamily(), prefillsContact },
        { checkoutAccount: linkedAccount, searchParams }
      );
      return form.checkoutCustomer.status === "linked"
        ? form.checkoutCustomer.existingCustomer.initialMode
        : undefined;
    };

    expect(await initialMode(true, { name: "Grace Hopper" })).toBe("contact");
    expect(await initialMode(false, { name: "Grace Hopper" })).toBe("account");
    expect(await initialMode(false, { customer: "contact" })).toBe("contact");
  });

  test.each([
    ["Googlebot", false],
    ["OAI-SearchBot", false],
    ["GPTBot", false],
    ["ExampleSpider", false],
    ["Mozilla/5.0", true],
    ["", true],
    [
      "Mozilla/5.0 (Linux; Android 11; CUBOT X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36",
      true,
    ],
    ["ChatGPT-User", true],
    ["Playwright", true],
  ] as const)(
    "keeps pricing and selects the availability preload for %s",
    async (userAgent, interactive) => {
      const family = createFakeFamily();
      const { form, preloads } = await loadForm(family, {
        headers: new Headers({ "user-agent": userAgent }),
      });
      expect(preloads.availabilityPreloads).toHaveLength(interactive ? 1 : 0);
      expect(form.initialAvailability).toHaveLength(interactive ? 1 : 0);
      expect(preloads.advertisedPriceRequests).toHaveLength(1);
      expect(family.offerings).toHaveBeenCalledWith(
        form.initialValues,
        form.initialAdvertisedPrices,
        expect.objectContaining({ locale: form.locale })
      );
    }
  );

  test("preloads prices and availability side by side and prices the offerings from them", async () => {
    const pricesStarted = Effect.runSync(Deferred.make<void>());
    const availabilityStarted = Effect.runSync(Deferred.make<void>());
    const seededPrices: ReadonlyArray<PreloadedAdvertisedPrice> = [];
    const seededAvailability: ReadonlyArray<PreloadedWorkspaceAvailability> =
      [];
    const preloads = recordReservationPagePreloads({
      // Each group waits for the other to start, so sequential preloads hang.
      advertisedPrices: () =>
        Deferred.succeed(pricesStarted, undefined).pipe(
          Effect.andThen(Deferred.await(availabilityStarted)),
          Effect.as(seededPrices)
        ),
      availability: () =>
        Deferred.succeed(availabilityStarted, undefined).pipe(
          Effect.andThen(Deferred.await(pricesStarted)),
          Effect.as(seededAvailability)
        ),
    });
    const family = createFakeFamily();

    const { form } = await withinOneSecond(
      loadForm(family, { searchParams: { selection: "linked" } }, preloads)
    );

    expect(preloads.advertisedPriceRequests).toEqual([
      family.preload.mock.results[0]?.value.advertisedPrices,
    ]);
    expect(form.initialAdvertisedPrices).toBe(seededPrices);
    expect(form.initialAvailability).toBe(seededAvailability);
    expect(family.offerings).toHaveBeenCalledWith(
      expect.objectContaining({ selection: "linked" }),
      seededPrices,
      expect.objectContaining({ locale: "en-US" })
    );
  });

  test("adds only the public prices the form doesn't load, and never gives the offerings a submitted code", async () => {
    const [publicPrice, ...otherPrices] = getCoworkDateAdvertisedPriceRequests({
      date: "2099-08-01",
      locale: "en-US",
    });
    assert(publicPrice);
    const family = createFakeFamily();
    family.preload.mockImplementation(() => ({
      advertisedPrices: otherPrices,
      availability: [],
    }));
    family.offeringPrices.mockImplementation(() => [
      ...otherPrices,
      publicPrice,
    ]);

    const { preloads } = await loadForm(family, {
      submittedCode: Schema.decodeUnknownSync(canonicalPromotionCodeSchema)(
        "PRIVATE10"
      ),
    });

    expect(preloads.advertisedPriceRequests).toEqual([
      [...otherPrices, publicPrice],
    ]);
    const publicScopes = [
      family.offeringPrices.mock.calls[0]?.[1],
      family.offerings.mock.calls[0]?.at(-1),
    ];
    for (const scope of publicScopes) {
      expect(scope).toMatchObject({ locale: "en-US" });
      expect(scope).not.toHaveProperty("submittedCode");
    }
  });
});
