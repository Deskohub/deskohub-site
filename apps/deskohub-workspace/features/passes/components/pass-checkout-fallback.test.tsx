import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Suspense } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { m } from "@/features/i18n";
import { PassCheckoutBoundary } from "./pass-checkout-fallback";
import { showOpenedStageScript } from "./pass-checkout-stage";

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

const locale = "cs-CZ";
const title = m.entryPackCheckoutTitle({}, { locale });

/** The placeholder a prerender shows, then the one for the opened address. */
const placeholders = async (address: {
  readonly step?: string;
  readonly order?: string;
}) => {
  const outer = PassCheckoutBoundary({
    children: null,
    kind: "entry-pack",
    locale,
    searchParams: Promise.resolve(address),
  });
  const content = outer.props.children;
  const inner = await content.type(content.props);
  expect([outer.type, inner.type]).toEqual([Suspense, Suspense]);
  return [outer, inner].map(({ props }) =>
    renderToStaticMarkup(props.fallback)
  );
};

test("never announces a current or finished step while the purchase loads", async () => {
  for (const address of [
    {},
    { step: "details" },
    { step: "pay", order: "order" },
  ]) {
    for (const placeholder of await placeholders(address)) {
      expect(placeholder).toContain('aria-busy="true"');
      expect(placeholder).not.toContain("aria-current");
      expect(placeholder).not.toContain(
        m.checkoutOrderStepCompleted({}, { locale })
      );
    }
  }
});

test("takes the size of the step the address opens", async () => {
  const [, choose] = await placeholders({});
  const [, details] = await placeholders({ step: "details" });
  const [, resumed] = await placeholders({ order: "order" });
  const [, pay] = await placeholders({ step: "pay", order: "order" });
  expect(new Set([choose, details, pay]).size).toBe(3);
  expect(resumed).toBe(details);
  // Payment opens on the order summary, without the purchase's own heading.
  expect(details).toContain(`>${title}</h1>`);
  expect(pay).not.toContain("<h1");
});

test("a prerendered placeholder shows only the step the address opens", async () => {
  const [shell = ""] = await placeholders({});
  const document = new DOMParser().parseFromString(shell, "text/html");
  const shown = () =>
    Array.from(
      document.querySelectorAll("[data-pass-stage]:not([hidden])"),
      (stage) => stage.getAttribute("data-pass-stage")
    );
  expect(shown()).toEqual(["choose"]);

  for (const [search, stage] of [
    ["", "choose"],
    ["?tier=open-space", "choose"],
    ["?step=details&tier=open-space", "details"],
    ["?order=order", "details"],
    ["?step=pay&order=order", "pay"],
  ] as const) {
    new Function("document", "location", showOpenedStageScript)(document, {
      search,
    });
    expect(shown()).toEqual([stage]);
  }
});
