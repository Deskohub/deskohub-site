import { beforeEach, expect, mock, test } from "bun:test";
import { Effect } from "effect";
import { Suspense } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getAccountSignInPath } from "@/features/account/routes";
import { type Locale, m } from "@/features/i18n";
import { type OrderId, orderIdSchema } from "@/features/order";
import { getEntryPackPayPath } from "@/features/passes/entry-pack-checkout";

import { rejectionOf } from "@/shared/testing/promise-outcome.test-utils";

let enabled = false;
// Resolves once the render reaches request time; a prerender never does.
let requestStarts: Promise<void> = Promise.resolve();
const connection = mock(() => requestStarts);
const nextServer = await import("next/server");
mock.module("next/server", () => ({ ...nextServer, connection }));
mock.module(
  "@/features/passes/backend/cowork-passes-release-gate.server",
  () => ({
    isCoworkPassesPageOpenAfterConnection: async () => enabled,
  })
);
mock.module("@/features/i18n/server/request-locale", () => ({
  runWithRequestLocale: (run: (locale: Locale) => unknown) => run("cs-CZ"),
}));
const ownedOrder = orderIdSchema.make("5413f44e-80ef-430e-9663-ddd7242a2ed0");
const readOwnedOrderLocale = mock((orderId: OrderId) =>
  Effect.succeed(orderId === ownedOrder ? "en-US" : undefined)
);
const entryPackOrders = await import(
  "@/features/passes/backend/entry-pack-order"
);
mock.module("@/features/passes/backend/entry-pack-order", () => ({
  ...entryPackOrders,
  readOwnedPassPurchaseOrderLocale: readOwnedOrderLocale,
}));
let checkoutReads = 0;
const workspaceEffect = await import("@/shared/backend/workspace-effect");
const runWorkspaceEffectOrElse = workspaceEffect.runWorkspaceEffectOrElse;
mock.module("@/shared/backend/workspace-effect", () => ({
  ...workspaceEffect,
  runWorkspaceEffectOrElse: (
    ...args: Parameters<typeof workspaceEffect.runWorkspaceEffectOrElse>
  ) =>
    args[0] === "passes.entry-pack-page"
      ? async () => {
          checkoutReads += 1;
          return {
            buyer: { kind: "signed-out" },
            validity: {},
            draft: undefined,
            handoff: undefined,
            discountCodeEntryEnabled: false,
          };
        }
      : runWorkspaceEffectOrElse(...args),
}));

const { PassCheckoutBoundary } = await import(
  "@/features/passes/components/pass-checkout-fallback"
);
const { default: EntryPackPage, generateMetadata } = await import("./page");
const searchParams = Promise.resolve({ tier: "open-space", size: "5" });

beforeEach(() => {
  enabled = false;
  requestStarts = Promise.resolve();
  checkoutReads = 0;
  connection.mockClear();
  readOwnedOrderLocale.mockClear();
});

test("the localized checkout route returns not found while passes are off", async () => {
  await expect(EntryPackPage({ searchParams })).rejects.toThrow(
    "NEXT_HTTP_ERROR_FALLBACK;404"
  );
});

test.each([EntryPackPage, generateMetadata])(
  "while passes are off an owned order reaches private status in its issued locale (%p)",
  async (render) => {
    const request = Promise.withResolvers<void>();
    requestStarts = request.promise;
    const pending = rejectionOf(
      render({ searchParams: Promise.resolve({ order: ownedOrder }) })
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(Bun.peek.status(pending)).toBe("pending");
    expect(connection).toHaveBeenCalledTimes(1);
    expect(readOwnedOrderLocale).not.toHaveBeenCalled();

    request.resolve();
    expect(await pending).toHaveProperty(
      "digest",
      `NEXT_REDIRECT;replace;/en-US/reservation/status/${ownedOrder};307;`
    );
    expect(readOwnedOrderLocale).toHaveBeenCalledTimes(1);
  }
);

test.each([EntryPackPage, generateMetadata])(
  "while passes are off unverified and malformed orders get the same 404 (%p)",
  async (render) => {
    for (const order of [undefined, "malformed", [ownedOrder, ownedOrder]]) {
      await expect(
        render({ searchParams: Promise.resolve({ order }) })
      ).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    }
    expect(connection).not.toHaveBeenCalled();
    expect(readOwnedOrderLocale).not.toHaveBeenCalled();
    await expect(
      render({ searchParams: Promise.resolve({ order: crypto.randomUUID() }) })
    ).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
  }
);

test("the localized checkout route opens when passes are available", async () => {
  enabled = true;
  expect(await EntryPackPage({ searchParams })).toBeTruthy();
});

test("a signed-out buyer returns to the same Entry pack Pay order after sign-in", async () => {
  enabled = true;
  const page = await EntryPackPage({
    searchParams: Promise.resolve({ order: ownedOrder, step: "pay" }),
  });
  const content = page.props.children;
  const callback = getAccountSignInPath(
    "cs-CZ",
    getEntryPackPayPath("cs-CZ", ownedOrder)
  );
  await expect(content.type(content.props)).rejects.toHaveProperty(
    "digest",
    `NEXT_REDIRECT;replace;${callback};307;`
  );
});

test("a checkout link keeps the order whose discount code comes next", async () => {
  enabled = true;
  const checkout = async (codeOrder: string) => {
    const page = await EntryPackPage({
      searchParams: Promise.resolve({ step: "details", codeOrder }),
    });
    const content = page.props.children;
    return content.type(content.props);
  };
  expect((await checkout(ownedOrder)).props.initialDiscountCodeOrderId).toBe(
    ownedOrder
  );
  expect(
    (await checkout("malformed")).props.initialDiscountCodeOrderId
  ).toBeUndefined();
});

test("an open checkout waits for a real request inside Suspense without gating metadata or the shell", async () => {
  enabled = true;
  const { promise: requestTime, resolve: startRequest } =
    Promise.withResolvers<void>();
  requestStarts = requestTime;

  const metadata = await generateMetadata({ searchParams });
  expect(metadata.robots).toEqual({ index: false, follow: false });
  expect(connection).not.toHaveBeenCalled();

  const page = await EntryPackPage({ searchParams });
  expect(page.type).toBe(PassCheckoutBoundary);
  expect(connection).not.toHaveBeenCalled();
  // The router scrolls a clicked link's page into view by its first content, so
  // the waiting page has to show some.
  const waiting = page.type(page.props);
  expect(waiting.type).toBe(Suspense);
  expect(renderToStaticMarkup(waiting.props.fallback)).toContain(
    m.entryPackCheckoutTitle({}, { locale: "cs-CZ" })
  );

  const content = page.props.children;
  const pending = content.type(content.props);
  await new Promise((resolve) => setImmediate(resolve));
  expect(Bun.peek.status(pending)).toBe("pending");
  expect(connection).toHaveBeenCalledTimes(1);
  expect(checkoutReads).toBe(0);

  startRequest();
  const checkout = await pending;
  expect(checkout.props).toMatchObject({
    locale: "cs-CZ",
    buyer: { kind: "signed-out" },
    initialProduct: { kind: "entry-pack", tier: "open-space", size: 5 },
    initialStep: "choose",
  });
  expect(checkoutReads).toBe(1);
});
