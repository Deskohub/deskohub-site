import { expect, mock } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { Effect } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { prerender } from "react-dom/static";
import { m } from "@/features/i18n";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import type { PreviewRoutes } from "./preview-routes.test-utils";

const request = new AsyncLocalStorage<{
  locale: SupportedLocale;
  headers: Headers;
}>();
const active = () => {
  const context = request.getStore();
  if (!context) throw new Error("Missing status page request");
  return context;
};

class Navigation extends Error {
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
          | "missing"
          | "reservation-sign-in",
      ]
    | [expected: "withdrawn" | "reservation-withdrawn", formattedAmount: string]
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
            expect(pass).toBe(expected === "paid" || expected === "withdrawn");
            expect(receipt).toBe(expected === "withdrawn");
            expect(
              hasTitle(m.checkoutStatusWithdrawnTitle({}, { locale }))
            ).toBe(expected === "reservation-withdrawn");
            if (formattedAmount !== undefined) {
              const message =
                expected === "withdrawn"
                  ? m.passStatusWithdrawalRefund
                  : m.checkoutStatusWithdrawnLead;
              expect(
                hasTitle(message({ amount: formattedAmount }, { locale }))
              ).toBe(true);
            }
            expect(confirmed).toBe(expected === "fulfilled");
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
      expected === "fulfilled" ||
        expected === "missing" ||
        expected === "reservation-sign-in" ||
        expected === "reservation-withdrawn"
        ? "backend"
        : "pass-status"
    )
  );
