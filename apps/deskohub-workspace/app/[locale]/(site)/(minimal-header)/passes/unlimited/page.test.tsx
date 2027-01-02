import { beforeEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect } from "effect";
import { Suspense } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type Locale, m } from "@/features/i18n";
import type { OrderId } from "@/features/order";

import { rejectionOf } from "@/shared/testing/promise-outcome.test-utils";

let enabled = false;
let buyerSignedIn = true;
let submittedOrderCommitted = false;
let submittedGift = true;
let commitAfterContinuationRead = false;
let submittedStatusOnly = false;
let pendingRenewal = false;
let renewalInProgress = false;
let autoRenewPreviewEnabled = false;
let storedAutoRenew = false;
let locale: Locale = "cs-CZ";
// Resolves once the render reaches request time; a prerender never does.
let requestStarts: Promise<void> = Promise.resolve();
const connection = mock(() => requestStarts);
const nextServer = await import("next/server");
mock.module("next/server", () => ({ ...nextServer, connection }));
const ownedOrder = "5413f44e-80ef-430e-9663-ddd7242a2ed0";
const submittedOrder = "5413f44e-80ef-430e-9663-ddd7242a2ed1";
const renewalSource = "5413f44e-80ef-430e-9663-ddd7242a2ed2";
const renewalSelection = {
  tier: "open-space",
  coffee: true,
  startDate: "2026-12-15",
};
const holderEmail = testEmailAddress("unlimited-route-holder");

const isCoworkUnlimitedAutoRenewalOpenAfterConnection = mock(
  async () => autoRenewPreviewEnabled
);
const readPassPurchaseBuyer = mock(() =>
  Effect.succeed(
    buyerSignedIn
      ? {
          kind: "linked",
          name: "Fixture Buyer",
          email: testEmailAddress("unlimited-route-buyer"),
        }
      : { kind: "signed-out" }
  )
);
const loadUnlimitedCheckoutContinuation = mock((orderId: OrderId) =>
  Effect.sync(() => {
    const owned =
      buyerSignedIn &&
      (orderId === ownedOrder ||
        (orderId === submittedOrder && submittedOrderCommitted));
    if (orderId === submittedOrder && commitAfterContinuationRead)
      submittedOrderCommitted = true;
    if (!owned) return undefined;
    if (orderId === submittedOrder && submittedStatusOnly)
      return { kind: "status", locale: "en-US" };
    return {
      kind: "details",
      locale: "cs-CZ",
      selection: { tier: "reserved-desk", startDate: "2026-12-01" },
      renewsPassId: pendingRenewal ? renewalSource : null,
      ...(storedAutoRenew && { autoRenew: true }),
      holderEmail:
        orderId === submittedOrder && !submittedGift ? undefined : holderEmail,
    };
  })
);
const readOwnedPassPurchaseOrderLocale = mock(
  (orderId: OrderId, product: string) =>
    Effect.succeed(
      buyerSignedIn &&
        (orderId === ownedOrder ||
          (orderId === submittedOrder && submittedOrderCommitted)) &&
        product === "unlimited"
        ? "en-US"
        : undefined
    )
);

beforeEach(() => {
  enabled = false;
  buyerSignedIn = true;
  submittedOrderCommitted = false;
  submittedGift = true;
  commitAfterContinuationRead = false;
  submittedStatusOnly = false;
  pendingRenewal = false;
  renewalInProgress = false;
  autoRenewPreviewEnabled = false;
  storedAutoRenew = false;
  locale = "cs-CZ";
  requestStarts = Promise.resolve();
  connection.mockClear();
  isCoworkUnlimitedAutoRenewalOpenAfterConnection.mockClear();
  readPassPurchaseBuyer.mockClear();
  loadUnlimitedCheckoutContinuation.mockClear();
  readOwnedPassPurchaseOrderLocale.mockClear();
});

mock.module(
  "@/features/passes/backend/cowork-passes-release-gate.server",
  () => ({
    isCoworkPassesPageOpenAfterConnection: async () => enabled,
  })
);
mock.module(
  "@/features/passes/backend/cowork-unlimited-auto-renewal-release-gate.server",
  () => ({
    isCoworkUnlimitedAutoRenewalOpenAfterConnection,
  })
);
mock.module("@/features/i18n/server/request-locale", () => ({
  runWithRequestLocale: (run: (locale: Locale) => unknown) => run(locale),
}));
mock.module("@/features/passes/backend/pass-purchase-buyer", () => ({
  readPassPurchaseBuyer,
}));
mock.module("@/features/discounts/discount-code-entry.server", () => ({
  getDiscountCodeEntryEnabled: Effect.succeed(false),
}));
const unlimitedPurchases = await import(
  "@/features/passes/backend/unlimited-pass-purchase"
);
mock.module("@/features/passes/backend/unlimited-pass-purchase", () => ({
  ...unlimitedPurchases,
  readUnlimitedCheckoutRenewal: (passId: OrderId, resumePending: boolean) => {
    if (!buyerSignedIn || passId !== renewalSource) {
      return Effect.succeed(undefined);
    }
    if (renewalInProgress) {
      return Effect.succeed({ kind: "in-progress" as const });
    }
    return Effect.succeed({
      kind: "open" as const,
      selection: renewalSelection,
      pendingOrderId:
        resumePending && pendingRenewal ? submittedOrder : undefined,
    });
  },
  loadUnlimitedCheckoutContinuation,
}));
mock.module("@/features/passes/unlimited-checkout-actions", () => ({
  beginUnlimitedCheckout: mock(),
  getUnlimitedCheckoutAvailability: mock(),
  payUnlimitedCheckout: mock(),
  repriceUnlimitedCheckout: mock(),
}));
mock.module("@/features/passes/backend/entry-pack-order", () => ({
  readOwnedPassPurchaseOrderLocale,
}));
mock.module("@/features/passes/backend/pass-checkout-handoff", () => ({
  readPassCheckoutHandoffForPage: (token: string) =>
    Effect.succeed(
      token === "opaque"
        ? {
            orderId: submittedOrder,
            holderEmail,
            predecessorOrderIds: [ownedOrder],
            product: { kind: "unlimited", selection: renewalSelection },
          }
        : undefined
    ),
}));

const { PassCheckoutBoundary } = await import(
  "@/features/passes/components/pass-checkout-fallback"
);
const { default: UnlimitedPassPage, generateMetadata } = await import("./page");

test.each([UnlimitedPassPage, generateMetadata])(
  "a closed release keeps an owned Unlimited order reachable in its issued locale (%p)",
  async (render) => {
    const request = Promise.withResolvers<void>();
    requestStarts = request.promise;
    const pending = rejectionOf(
      render({
        searchParams: Promise.resolve({ order: ownedOrder, step: "pay" }),
      })
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(Bun.peek.status(pending)).toBe("pending");
    expect(connection).toHaveBeenCalledTimes(1);
    expect(readOwnedPassPurchaseOrderLocale).not.toHaveBeenCalled();

    request.resolve();
    expect(await pending).toHaveProperty(
      "digest",
      `NEXT_REDIRECT;replace;/en-US/reservation/status/${ownedOrder};307;`
    );
    expect(readOwnedPassPurchaseOrderLocale).toHaveBeenCalledTimes(1);
  }
);

test.each([UnlimitedPassPage, generateMetadata])(
  "a closed release rejects a submitted ID until its order is owned (%p)",
  async (render) => {
    const searchParams = Promise.resolve({
      tier: "open-space",
      startDate: "2026-12-15",
      step: "details",
      predecessorOrder: ownedOrder,
      submittedOrder,
    });
    await expect(render({ searchParams })).rejects.toThrow(
      "NEXT_HTTP_ERROR_FALLBACK;404"
    );
    submittedOrderCommitted = true;
    await expect(render({ searchParams })).rejects.toHaveProperty(
      "digest",
      `NEXT_REDIRECT;replace;/en-US/reservation/status/${submittedOrder};307;`
    );
  }
);

test.each([UnlimitedPassPage, generateMetadata])(
  "a closed release returns one not-found response for all other visitors (%p)",
  async (render) => {
    for (const order of [undefined, "malformed", [ownedOrder, ownedOrder]]) {
      await expect(
        render({ searchParams: Promise.resolve({ order }) })
      ).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    }
    expect(connection).not.toHaveBeenCalled();
    expect(readOwnedPassPurchaseOrderLocale).not.toHaveBeenCalled();
    await expect(
      render({ searchParams: Promise.resolve({ order: crypto.randomUUID() }) })
    ).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
  }
);

test("the open checkout route serves noindex metadata and a selection page", async () => {
  enabled = true;
  const searchParams = Promise.resolve({
    tier: "reserved-desk-workstation",
    startDate: "2026-12-01",
  });
  expect(await generateMetadata({ searchParams })).toMatchObject({
    robots: { index: false, follow: false },
  });
  expect(await UnlimitedPassPage({ searchParams })).toBeTruthy();
});

const selectionQuery = {
  tier: "open-space",
  startDate: "2026-12-15",
  coffee: "true",
  step: "details",
};
const editedSelectionQuery = {
  ...selectionQuery,
  supersedeOrder: ownedOrder,
};

async function renderContent(query: Record<string, string | string[]>) {
  enabled = true;
  const page = await UnlimitedPassPage({
    searchParams: Promise.resolve(query),
  });
  const content = page.props.children;
  return content.type(content.props);
}

test("Choose and Details can reload before the gift handoff has an order", async () => {
  const query = {
    handoff: "opaque",
    tier: "reserved-desk",
    startDate: "2026-12-20",
  };
  const choose = await renderContent(query);
  expect(choose.props.children.props).toMatchObject({
    initialHandoff: {
      token: "opaque",
      orderId: submittedOrder,
      predecessorOrderIds: [ownedOrder],
    },
    initialDetails: undefined,
    initialStartDate: query.startDate,
    draft: { kind: "resume", orderId: submittedOrder, holderEmail },
  });
  const details = await renderContent({ ...query, step: "details" });
  expect(details.props.children.props).toMatchObject({
    initialDetails: { tier: query.tier, startDate: query.startDate },
    draft: { kind: "resume", orderId: submittedOrder, holderEmail },
  });
});

test("a renewal preselects the holder's prior configuration and authoritative exclusive end", async () => {
  const content = await renderContent({ renew: renewalSource });
  expect(content.props.children.props).toMatchObject({
    renewsPassId: renewalSource,
    initialOptions: renewalSelection,
    initialStartDate: renewalSelection.startDate,
  });
  const details = await renderContent({
    renew: renewalSource,
    step: "details",
    tier: "reserved-desk",
    startDate: "2026-12-21",
  });
  expect(details.props.children.props.initialDetails).toEqual({
    tier: "reserved-desk",
    startDate: renewalSelection.startDate,
  });
});

test("auto renewal needs an opted-in preview and a locale with renewal terms", async () => {
  const query = { ...selectionQuery, autoRenew: "true" };
  const gateClosed = await renderContent(query);
  expect(gateClosed.props.children.props).toMatchObject({
    autoRenewAvailable: false,
    initialAutoRenew: false,
  });
  autoRenewPreviewEnabled = true;
  const oneTime = await renderContent(selectionQuery);
  expect(oneTime.props.children.props).toMatchObject({
    autoRenewAvailable: true,
    initialAutoRenew: false,
  });
  const selected = await renderContent(query);
  expect(selected.props.children.props).toMatchObject({
    autoRenewAvailable: true,
    initialAutoRenew: true,
  });
  locale = "de-DE";
  const unsupported = await renderContent(query);
  expect(unsupported.props.children.props).toMatchObject({
    autoRenewAvailable: false,
    initialAutoRenew: false,
  });
});

test("resumed drafts use their stored choice and handoffs suppress auto renewal", async () => {
  autoRenewPreviewEnabled = true;
  submittedOrderCommitted = true;
  const withAutoRenew = { ...selectionQuery, autoRenew: "true" };
  for (const query of [
    { ...withAutoRenew, handoff: "opaque" },
    { ...withAutoRenew, submittedOrder },
  ]) {
    const content = await renderContent(query);
    expect(content.props.children.props).toMatchObject({
      autoRenewAvailable: false,
      initialAutoRenew: false,
    });
  }
  submittedGift = false;
  const oneTime = await renderContent({ ...withAutoRenew, submittedOrder });
  expect(oneTime.props.children.props.initialAutoRenew).toBe(false);
  storedAutoRenew = true;
  const recurring = await renderContent({ ...selectionQuery, submittedOrder });
  expect(recurring.props.children.props.initialAutoRenew).toBe(true);
});

test("a manual renewal keeps its start date and defaults to prepaid with optional auto renewal", async () => {
  autoRenewPreviewEnabled = true;
  const oneTime = await renderContent({ renew: renewalSource });
  expect(oneTime.props.children.props).toMatchObject({
    renewsPassId: renewalSource,
    initialStartDate: renewalSelection.startDate,
    autoRenewAvailable: true,
    initialAutoRenew: false,
  });

  const selected = await renderContent({
    ...selectionQuery,
    renew: renewalSource,
    autoRenew: "true",
  });
  expect(selected.props.children.props).toMatchObject({
    renewsPassId: renewalSource,
    initialStartDate: renewalSelection.startDate,
    initialAutoRenew: true,
  });
});

test("a renewal rejects invalid, repeated, or ineligible source IDs", async () => {
  for (const renew of [
    "invalid",
    [renewalSource, renewalSource],
    crypto.randomUUID(),
  ]) {
    await expect(renderContent({ renew })).rejects.toThrow(
      "NEXT_HTTP_ERROR_FALLBACK;404"
    );
  }
});

test("a bare renewal link returns through sign-in with its source ID", async () => {
  buyerSignedIn = false;
  await expect(renderContent({ renew: renewalSource })).rejects.toHaveProperty(
    "digest",
    expect.stringContaining(
      encodeURIComponent(`/cs-CZ/passes/unlimited?renew=${renewalSource}`)
    )
  );
});

test("a bare renewal link redirects to account passes when automatic renewal is running", async () => {
  renewalInProgress = true;
  await expect(renderContent({ renew: renewalSource })).rejects.toHaveProperty(
    "digest",
    "NEXT_REDIRECT;replace;/cs-CZ/account/passes;307;"
  );
  expect(loadUnlimitedCheckoutContinuation).not.toHaveBeenCalled();
});

test("a bare renewal link resumes the existing draft, which retains its source without the query", async () => {
  pendingRenewal = true;
  submittedOrderCommitted = true;
  await expect(renderContent({ renew: renewalSource })).rejects.toHaveProperty(
    "digest",
    expect.stringContaining(`order=${submittedOrder}`)
  );
  const content = await renderContent({
    order: submittedOrder,
    step: "details",
  });
  expect(content.props.children.props.renewsPassId).toBe(renewalSource);
  await expect(
    renderContent({
      order: submittedOrder,
      step: "details",
      renew: ownedOrder,
    })
  ).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
});

test("an auto-renew renewal link replaces a pending one-time draft and preserves autoRenew", async () => {
  autoRenewPreviewEnabled = true;
  pendingRenewal = true;
  submittedOrderCommitted = true;
  submittedGift = false;

  await expect(
    renderContent({ renew: renewalSource, autoRenew: "true" })
  ).rejects.toHaveProperty(
    "digest",
    expect.stringMatching(
      new RegExp(
        `renew=${renewalSource}&autoRenew=true.*supersedeOrder=${submittedOrder}`
      )
    )
  );

  const replaced = await renderContent({
    ...selectionQuery,
    supersedeOrder: submittedOrder,
    renew: renewalSource,
    autoRenew: "true",
  });
  expect(replaced.props.children.props).toMatchObject({
    renewsPassId: renewalSource,
    autoRenewAvailable: true,
    initialAutoRenew: true,
    draft: { kind: "replace", orderId: submittedOrder, holderEmail: null },
  });

  storedAutoRenew = true;
  await expect(
    renderContent({ renew: renewalSource, autoRenew: "true" })
  ).rejects.toHaveProperty(
    "digest",
    expect.stringMatching(
      new RegExp(
        `renew=${renewalSource}&autoRenew=true.*order=${submittedOrder}`
      )
    )
  );

  autoRenewPreviewEnabled = false;
  await expect(
    renderContent({ renew: renewalSource, autoRenew: "true" })
  ).rejects.toHaveProperty(
    "digest",
    expect.not.stringContaining("autoRenew=true")
  );
});

test("reload restores an owned submitted draft to Details using the committed selection and holder", async () => {
  submittedOrderCommitted = true;
  const content = await renderContent({
    ...selectionQuery,
    submittedOrder,
    supersedeOrder: ownedOrder,
    predecessorOrder: ownedOrder,
  });
  expect(content.props.children.props).toMatchObject({
    draft: {
      kind: "submitted",
      orderId: submittedOrder,
      holderEmail,
      predecessorOrderIds: [ownedOrder],
      supersedeOrderId: ownedOrder,
    },
    initialDetails: { tier: "reserved-desk", startDate: "2026-12-01" },
    initialPayment: undefined,
  });
});

test("reload before commit retains submitted and predecessor IDs without restoring another draft's holder", async () => {
  const unresolvedOrder = crypto.randomUUID();
  const content = await renderContent({
    ...selectionQuery,
    predecessorOrder: [unresolvedOrder, ownedOrder, unresolvedOrder],
    submittedOrder,
  });
  const props = content.props.children.props;
  expect(props).toMatchObject({
    draft: {
      kind: "submitted",
      orderId: submittedOrder,
      predecessorOrderIds: [unresolvedOrder, ownedOrder],
      legacyPredecessorOrderIds: [unresolvedOrder, ownedOrder],
    },
    initialDetails: {
      tier: "open-space",
      startDate: "2026-12-15",
      coffee: true,
    },
    initialPayment: undefined,
  });
  expect(props.draft).not.toHaveProperty("holderEmail");
  expect(props.draft).not.toHaveProperty("supersedeOrderId");
});

test("a shipped edit link preserves ambiguous predecessors without prefilling account data", async () => {
  const query = { ...selectionQuery, predecessorOrder: ownedOrder };
  const shipped = await renderContent(query);
  expect(shipped.props.children.props.draft).toEqual({
    kind: "edit",
    predecessorOrderIds: [ownedOrder],
    legacyPredecessorOrderIds: [ownedOrder],
  });
  const modern = await renderContent({ ...query, predecessorMode: "history" });
  expect(modern.props.children.props.draft).toEqual({
    kind: "edit",
    predecessorOrderIds: [ownedOrder],
  });
  const editedOrder = crypto.randomUUID();
  const mixed = await renderContent({
    ...query,
    predecessorOrder: [editedOrder, ownedOrder],
    supersedeOrder: editedOrder,
    legacyPredecessorOrder: ownedOrder,
  });
  expect(mixed.props.children.props.draft).toEqual({
    kind: "edit",
    predecessorOrderIds: [editedOrder, ownedOrder],
    supersedeOrderId: editedOrder,
    legacyPredecessorOrderIds: [ownedOrder],
  });
});

test("reload distinguishes an owned self-purchase from a submission that has not committed", async () => {
  submittedOrderCommitted = true;
  submittedGift = false;
  const content = await renderContent({ ...selectionQuery, submittedOrder });
  expect(content.props.children.props.draft).toMatchObject({
    kind: "submitted",
    orderId: submittedOrder,
    holderEmail: null,
  });
});

test("an order committed after the reload's owner read stays on Details", async () => {
  commitAfterContinuationRead = true;
  const content = await renderContent({ ...selectionQuery, submittedOrder });
  expect(submittedOrderCommitted).toBe(true);
  expect(content.props.children.props).toMatchObject({
    draft: { kind: "submitted", orderId: submittedOrder },
    initialDetails: {
      tier: "open-space",
      startDate: "2026-12-15",
      coffee: true,
    },
    initialPayment: undefined,
  });
});

test("an owned status-only submission continues to its issued status page", async () => {
  submittedOrderCommitted = true;
  submittedStatusOnly = true;
  await expect(
    renderContent({ ...selectionQuery, submittedOrder })
  ).rejects.toHaveProperty(
    "digest",
    `NEXT_REDIRECT;replace;/en-US/reservation/status/${submittedOrder};307;`
  );
});

test("an owned replacement survives reload with the edited selection", async () => {
  const content = await renderContent(editedSelectionQuery);
  expect(content.props.children.props).toMatchObject({
    draft: { kind: "replace", orderId: ownedOrder },
    initialDetails: {
      tier: "open-space",
      startDate: "2026-12-15",
      coffee: true,
    },
  });
});

test("sign-in continues to the same edited selection and checks predecessor ownership", async () => {
  buyerSignedIn = false;
  try {
    await expect(renderContent(editedSelectionQuery)).rejects.toHaveProperty(
      "digest",
      expect.stringContaining(
        `startDate%3D2026-12-15%26supersedeOrder%3D${ownedOrder}`
      )
    );
  } finally {
    buyerSignedIn = true;
  }
  await expect(
    renderContent({
      ...editedSelectionQuery,
      supersedeOrder: crypto.randomUUID(),
    })
  ).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
});

test("a checkout link keeps the order whose discount code comes next, also through sign-in", async () => {
  const query = {
    tier: "open-space",
    startDate: "2026-12-15",
    step: "details",
    submittedOrder,
    predecessorMode: "history",
    predecessorOrder: renewalSource,
    codeOrder: ownedOrder,
  };
  const content = await renderContent(query);
  expect(content.props.children.props).toMatchObject({
    initialDiscountCodeOrderId: ownedOrder,
  });
  const malformed = await renderContent({ ...query, codeOrder: "malformed" });
  expect(
    malformed.props.children.props.initialDiscountCodeOrderId
  ).toBeUndefined();

  buyerSignedIn = false;
  await expect(renderContent(query)).rejects.toHaveProperty(
    "digest",
    expect.stringContaining(`codeOrder%3D${ownedOrder}`)
  );
});

test("an open checkout waits for a real request inside Suspense without gating metadata or the shell", async () => {
  enabled = true;
  const { promise: requestTime, resolve: startRequest } =
    Promise.withResolvers<void>();
  requestStarts = requestTime;
  const searchParams = Promise.resolve({
    tier: "reserved-desk",
    startDate: "2026-12-01",
    order: ownedOrder,
  });

  const metadata = await generateMetadata({ searchParams });
  expect(metadata.robots).toEqual({ index: false, follow: false });
  expect(connection).not.toHaveBeenCalled();

  const page = await UnlimitedPassPage({ searchParams });
  expect(page.type).toBe(PassCheckoutBoundary);
  expect(connection).not.toHaveBeenCalled();
  // The router scrolls a clicked link's page into view by its first content, so
  // the waiting page has to show some.
  const waiting = page.type(page.props);
  expect(waiting.type).toBe(Suspense);
  expect(renderToStaticMarkup(waiting.props.fallback)).toContain(
    m.unlimitedPassCheckoutTitle({}, { locale: "cs-CZ" })
  );

  const content = page.props.children;
  const pending = content.type(content.props);
  await new Promise((resolve) => setImmediate(resolve));
  expect(Bun.peek.status(pending)).toBe("pending");
  expect(connection).toHaveBeenCalledTimes(1);
  expect(readPassPurchaseBuyer).not.toHaveBeenCalled();
  expect(loadUnlimitedCheckoutContinuation).not.toHaveBeenCalled();
  expect(
    isCoworkUnlimitedAutoRenewalOpenAfterConnection
  ).not.toHaveBeenCalled();

  startRequest();
  const checkout = await pending;
  expect(checkout.props.children.props).toMatchObject({
    locale: "cs-CZ",
    initialStartDate: "2026-12-01",
    draft: { kind: "resume", orderId: ownedOrder, holderEmail },
  });
  expect(isCoworkUnlimitedAutoRenewalOpenAfterConnection).toHaveBeenCalledTimes(
    1
  );
  expect(readPassPurchaseBuyer).toHaveBeenCalledTimes(1);
  expect(loadUnlimitedCheckoutContinuation).toHaveBeenCalledTimes(1);
});
