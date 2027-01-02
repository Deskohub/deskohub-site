import { expect, mock } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { Effect } from "effect";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prerender } from "react-dom/static";
import type { CustomerReservationHistory } from "@/features/account/contracts";
import { m } from "@/features/i18n";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import type {
  PreviewRequestCalls,
  PreviewRoutes,
} from "./preview-routes.test-utils";

const request = new AsyncLocalStorage<{
  locale: SupportedLocale;
  headers: Headers;
}>();
const active = () => {
  const context = request.getStore();
  if (!context) throw new Error("Missing status page request");
  return context;
};

export class Navigation extends Error {
  constructor(readonly location?: string) {
    super("Status page navigation");
  }
}

// Supply Next's request and navigation context. Keep the route, both page
// components and all their data sources real.
const navigation = { ...(await import("next/navigation")) };
const nextHeaders = { ...(await import("next/headers")) };
mock.module("next/root-params", () => ({
  locale: async () => active().locale,
}));
mock.module("next/headers", () => ({
  ...nextHeaders,
  headers: async () => active().headers,
  cookies: async () => {
    const { NextRequest } = await import("next/server");
    return new NextRequest("https://workspace.example.invalid/", {
      headers: active().headers,
    }).cookies;
  },
}));
mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({
    refresh() {
      throw new Error("Unexpected refresh while prerendering");
    },
  }),
  notFound: () => {
    throw new Navigation();
  },
  redirect: (path: string) => {
    throw new Navigation(path);
  },
}));
const { CheckoutStatusRoute } = await import(
  "@/features/checkout/components/checkout-status-route"
);

// Pass purchases add a buyer-authorized read after the order lookup.
// An offered withdrawal also needs a live quote.
const statusCalls = {
  missing: 1,
  "reservation-sign-in": 1,
  fulfilled: 1,
  "reservation-withdrawn": 1,
  "reservation-offered": 2,
  paid: 2,
  forbidden: 2,
  "sign-in": 2,
  withdrawn: 2,
  "refund-pending": 2,
  "pass-offered": 3,
  "pass-closed": 3,
} as const;

export const checkInstalledStatusPage = (
  web: ReturnType<PreviewRoutes["web"]>,
  locale: SupportedLocale,
  orderId: string,
  ...[expected, formattedAmount]:
    | [
        expected:
          | "paid"
          | "forbidden"
          | "sign-in"
          | "fulfilled"
          | "reservation-offered"
          | "pass-offered"
          | "pass-closed"
          | "missing"
          | "reservation-sign-in",
      ]
    | [
        expected: "withdrawn" | "refund-pending" | "reservation-withdrawn",
        formattedAmount: string,
      ]
) =>
  Effect.promise(() =>
    web.request(
      Effect.gen(function* () {
        const headers = yield* currentRequestHeaders;
        return yield* Effect.promise(() =>
          request.run({ locale, headers }, async () => {
            const errors: unknown[] = [];
            const { prelude } = await prerender(
              await CheckoutStatusRoute({
                params: Promise.resolve({ orderId }),
                searchParams: Promise.resolve({ outcome: "success" }),
              }),
              {
                onError: (e) => {
                  errors.push(e);
                },
              }
            );
            const body = await new Response(prelude).text();
            const hasTitle = (title: string) =>
              body.includes(renderToStaticMarkup(title));
            const pass = body.includes('data-entry-pack-status="paid"');
            const receipt = hasTitle(m.withdrawalReceivedTitle({}, { locale }));
            const confirmed = hasTitle(
              m.checkoutStatusFulfilledTitle({}, { locale })
            );
            expect(pass).toBe(
              expected === "paid" ||
                expected === "withdrawn" ||
                expected === "pass-offered" ||
                expected === "pass-closed"
            );
            expect(
              hasTitle(m.reservationWithdrawalAction({}, { locale }))
            ).toBe(
              expected === "reservation-offered" || expected === "pass-offered"
            );
            expect(
              body.includes('data-entry-pack-status="refund_required"')
            ).toBe(expected === "refund-pending");
            expect(receipt).toBe(
              expected === "withdrawn" || expected === "refund-pending"
            );
            expect(
              hasTitle(m.checkoutStatusWithdrawnTitle({}, { locale }))
            ).toBe(expected === "reservation-withdrawn");
            if (formattedAmount !== undefined) {
              const message =
                expected === "withdrawn" || expected === "refund-pending"
                  ? m.passStatusWithdrawalRefund
                  : m.checkoutStatusWithdrawnLead;
              expect(
                hasTitle(message({ amount: formattedAmount }, { locale }))
              ).toBe(true);
            }
            expect(confirmed).toBe(
              expected === "fulfilled" || expected === "reservation-offered"
            );
            expect(
              hasTitle(m.checkoutStatusNotFoundTitle({}, { locale }))
            ).toBe(expected === "missing");
            if (
              expected === "forbidden" ||
              expected === "sign-in" ||
              expected === "reservation-sign-in"
            ) {
              expect(errors).toHaveLength(1);
              const [error] = errors;
              if (!(error instanceof Navigation)) throw error;
              if (expected === "forbidden")
                expect(error.location).toBeUndefined();
              else {
                const destination = new URL(
                  error.location ?? "",
                  "https://workspace.example.invalid"
                );
                expect(destination.pathname).toBe(`/${locale}/auth/sign-in`);
                expect(destination.searchParams.get("returnTo")).toBe(
                  `/${locale}/reservation/status/${orderId}?outcome=success`
                );
              }
            } else if (errors.length) throw errors[0];
          })
        );
      }),
      "GET",
      statusCalls[expected]
    )
  );

/** Run a cached page read inside the installed Next.js request. */
export const loadInstalledPage = <A>(
  web: ReturnType<PreviewRoutes["web"]>,
  locale: SupportedLocale,
  read: () => Promise<A>,
  calls: PreviewRequestCalls = 1
) =>
  Effect.promise(() =>
    web.request(
      Effect.gen(function* () {
        const headers = yield* currentRequestHeaders;
        return yield* Effect.promise(() =>
          request.run({ locale, headers }, read)
        );
      }),
      "GET",
      calls
    )
  );

/** Redirecting CLI forms resolve the locale once more for the destination. */
export const runCheckoutAction = <A>(
  web: ReturnType<PreviewRoutes["web"]>,
  locale: SupportedLocale,
  action: () => Promise<A>,
  path:
    | "/reservation/cowork"
    | "/passes/unlimited"
    | "/account"
    | "/admin/administrators"
    | "/admin/email-campaigns"
    | "/admin/email-audiences"
    | "/admin/email-campaigns/library"
    | "/admin/access-codes"
    | "/admin/customers"
    | "/admin/reservations"
    | "/admin/passes"
    | "/admin/invoices"
    | "/admin/cli/sessions"
    | "/admin/cli/authenticate" = "/account",
  calls: 1 | 2 | 3 = 2
) =>
  Effect.promise(() =>
    web.request(
      Effect.gen(function* () {
        const headers = yield* currentRequestHeaders;
        const input = new Headers(headers);
        input.set(
          "referer",
          `https://workspace.example.invalid/${locale}${path}`
        );
        return yield* Effect.promise(() =>
          request.run({ locale, headers: input }, action)
        );
      }),
      "POST",
      calls
    )
  );

export const checkInstalledHistory = (
  history: CustomerReservationHistory,
  locale: SupportedLocale,
  status: "confirmed" | "cancelled",
  canWithdraw: boolean
) =>
  Effect.promise(async () => {
    const { ReservationHistory } = await import(
      "@/features/account/components/reservation-history"
    );
    const body = renderToStaticMarkup(
      createElement(ReservationHistory, { history, locale })
    );
    // Keep the customer view out of assertion failures.
    expect(body.includes(`data-account-reservation-status="${status}"`)).toBe(
      true
    );
    const label =
      status === "confirmed"
        ? m.reservationStatusConfirmed({}, { locale })
        : m.reservationStatusCancelled({}, { locale });
    expect(body.includes(renderToStaticMarkup(label))).toBe(true);
    expect(
      body.includes(
        renderToStaticMarkup(m.reservationWithdrawalAction({}, { locale }))
      )
    ).toBe(canWithdraw);
  });
