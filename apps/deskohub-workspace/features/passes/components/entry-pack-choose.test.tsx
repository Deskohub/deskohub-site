import { afterAll, afterEach, expect, mock, test } from "bun:test";
import assert from "node:assert/strict";
import { useState } from "react";
import { type Locale, m } from "@/features/i18n";
import { currencyCZK } from "@/shared/money/currencies";
import { formatMoney } from "@/shared/money/money";
import { elementOf } from "@/shared/testing/dom-element.test-utils";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import {
  type EntryPackProduct,
  type EntryPackSize,
  passTiers,
} from "../pass-offer";
import { formatPassDate, getEntryPackCoffeeCopy } from "../pass-offer.i18n";

mock.module("next/image", () => ({
  default: ({ alt, className }: { alt?: string; className?: string }) => (
    // biome-ignore lint/performance/noImgElement: lightweight test double for next/image
    <img alt={alt ?? ""} className={className} data-seat-thumbnail="" />
  ),
}));

registerWorkspaceComponentTestEnv();
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { EntryPackChoose } = await import("./entry-pack-choose");

afterEach(cleanup);
afterAll(unregisterWorkspaceComponentTestEnv);

const defaultValidity: Partial<Record<EntryPackSize, string>> = {
  5: "2027-02-15",
  10: "2027-03-15",
};

function StatefulEntryPackChoose({
  locale,
  initialProduct,
  validity = defaultValidity,
  onContinue = () => {},
}: {
  readonly locale: Locale;
  readonly initialProduct: EntryPackProduct;
  readonly validity?: Partial<Record<EntryPackSize, string>>;
  readonly onContinue?: () => void;
}) {
  const [product, setProduct] = useState(initialProduct);
  return (
    <EntryPackChoose
      locale={locale}
      product={product}
      validity={validity}
      onChange={setProduct}
      onContinue={onContinue}
    />
  );
}

test("renders pack size before desk type and updates per-day rates and summary for the chosen size", () => {
  const locale = "cs-CZ";
  const view = render(
    <StatefulEntryPackChoose
      locale={locale}
      initialProduct={{ kind: "entry-pack", tier: "open-space", size: 5 }}
    />
  );

  const groups = view.getAllByRole("radiogroup");
  expect(groups).toHaveLength(2);
  expect(groups[0]?.getAttribute("aria-labelledby")).toBeTruthy();
  expect(
    view.getByRole("radiogroup", {
      name: m.entryPackCheckoutSizeHeading({}, { locale }),
    })
  ).toBe(groups[0]);
  expect(
    view.getByRole("radiogroup", {
      name: m.entryPackCheckoutSeatHeading({}, { locale }),
    })
  ).toBe(groups[1]);
  expect(view.container.querySelectorAll("[data-seat-thumbnail]")).toHaveLength(
    3
  );

  const rateText = (czk: number) =>
    m.entryPackCheckoutPerDay(
      { price: formatMoney(currencyCZK(czk * 100), locale) },
      { locale }
    );

  // 5-entry pack shows 5-entry daily rates and totals
  expect(
    view.container.querySelector('[data-entry-pack-tier="open-space"]')
      ?.textContent
  ).toContain(rateText(230));
  expect(
    view.container.querySelector('[data-entry-pack-tier="reserved-desk"]')
      ?.textContent
  ).toContain(m.entryPackCheckoutReservedDesk({}, { locale }));
  expect(
    view.container.querySelector('[data-entry-pack-tier="reserved-desk"]')
      ?.textContent
  ).toContain(rateText(318));
  expect(
    view.container.querySelector(
      '[data-entry-pack-tier="reserved-desk-workstation"]'
    )?.textContent
  ).toContain(m.entryPackCheckoutWorkstation({}, { locale }));
  expect(
    view.container.querySelector(
      '[data-entry-pack-tier="reserved-desk-workstation"]'
    )?.textContent
  ).toContain(rateText(410));

  expect(
    view.getByText(
      m.entryPackCheckoutSummarySelection(
        {
          seat: m.passTierOpenSpace({}, { locale }),
          entries: m.passEntryCount({ count: 5 }, { locale }),
        },
        { locale }
      )
    )
  ).toBeDefined();
  expect(
    view.getByText(
      m.entryPackCheckoutValidUntilDate(
        { date: formatPassDate("2027-02-15", locale) },
        { locale }
      )
    )
  ).toBeDefined();
  expect(view.getByRole("status").textContent).toBe(
    formatMoney(currencyCZK(115_000), locale)
  );

  // Switching to 10 entries updates every seat daily rate, expiry, and total
  fireEvent.click(
    view.getByRole("radio", {
      name: (name) =>
        name.includes(m.passEntryCount({ count: 10 }, { locale })),
    })
  );
  expect(
    view.container.querySelector('[data-entry-pack-tier="open-space"]')
      ?.textContent
  ).toContain(rateText(219));
  expect(
    view.container.querySelector('[data-entry-pack-tier="reserved-desk"]')
      ?.textContent
  ).toContain(rateText(309));
  expect(
    view.container.querySelector(
      '[data-entry-pack-tier="reserved-desk-workstation"]'
    )?.textContent
  ).toContain(rateText(399));

  expect(
    view.getByText(
      m.entryPackCheckoutSummarySelection(
        {
          seat: m.passTierOpenSpace({}, { locale }),
          entries: m.passEntryCount({ count: 10 }, { locale }),
        },
        { locale }
      )
    )
  ).toBeDefined();
  expect(
    view.getByText(
      m.entryPackCheckoutValidUntilDate(
        { date: formatPassDate("2027-03-15", locale) },
        { locale }
      )
    )
  ).toBeDefined();
  expect(view.getByRole("status").textContent).toBe(
    formatMoney(currencyCZK(219_000), locale)
  );
});

test("says before buying who can change a booked day and what coffee costs at each desk", () => {
  const locale = "cs-CZ";
  const view = render(
    <StatefulEntryPackChoose
      locale={locale}
      initialProduct={{ kind: "entry-pack", tier: "open-space", size: 5 }}
    />
  );

  expect(
    view.container.querySelector(`a[href="/${locale}/contact"]`)?.parentElement
      ?.textContent
  ).toBe(
    m
      .coworkEntryPackBookingNotice({}, { locale })
      .replaceAll(/<\/?contact>/g, "")
  );
  for (const tier of passTiers) {
    expect(
      view.container.querySelector(`[data-entry-pack-tier="${tier}"]`)
        ?.textContent
    ).toContain(getEntryPackCoffeeCopy(tier, locale));
  }
  expect(getEntryPackCoffeeCopy("open-space", locale)).toContain(
    formatMoney(currencyCZK(5000), locale)
  );
});

test("collapses Open Space rules by default and hides them for other seats", () => {
  const locale = "cs-CZ";
  const view = render(
    <StatefulEntryPackChoose
      locale={locale}
      initialProduct={{ kind: "entry-pack", tier: "open-space", size: 5 }}
    />
  );

  const details = elementOf(
    view.container.querySelector("details"),
    HTMLDetailsElement
  );
  expect(details.open).toBe(false);
  expect(details.querySelector("summary")?.textContent).toBe(
    m.entryPackCheckoutOpenSpaceRulesToggle({}, { locale })
  );
  expect(details.textContent).toContain(
    m.reservationOpenSpaceEtiquette({}, { locale })
  );

  fireEvent.click(
    view.getByRole("radio", {
      name: (name) =>
        name.includes(m.entryPackCheckoutWorkstation({}, { locale })),
    })
  );
  expect(view.container.querySelector("details")).toBeNull();
  expect(
    view.getByText(
      m.entryPackCheckoutSummarySelection(
        {
          seat: m.entryPackCheckoutWorkstation({}, { locale }),
          entries: m.passEntryCount({ count: 5 }, { locale }),
        },
        { locale }
      )
    )
  ).toBeDefined();
  expect(view.getByRole("status").textContent).toBe(
    formatMoney(currencyCZK(205_000), locale)
  );
});

test("falls back to validity months when expiry date is missing and submits on Continue", () => {
  const locale = "en-US";
  let continued = 0;
  const view = render(
    <StatefulEntryPackChoose
      locale={locale}
      initialProduct={{
        kind: "entry-pack",
        tier: "reserved-desk-workstation",
        size: 10,
      }}
      validity={{}}
      onContinue={() => {
        continued += 1;
      }}
    />
  );

  expect(
    view.getByText(
      m.entryPackCheckoutSummarySelection(
        {
          seat: m.entryPackCheckoutWorkstation({}, { locale }),
          entries: m.passEntryCount({ count: 10 }, { locale }),
        },
        { locale }
      )
    )
  ).toBeDefined();
  expect(view.getByRole("status").textContent).toBe(
    formatMoney(currencyCZK(399_000), locale)
  );
  const summaryValidityMatches = view.getAllByText(
    m.entryPackCheckoutValidityMonths({ months: 3 }, { locale })
  );
  expect(summaryValidityMatches.length).toBeGreaterThanOrEqual(2);

  const submit = view.getByRole("button", {
    name: m.checkoutContinueButton({}, { locale }),
  });
  assert(submit);
  fireEvent.click(submit);
  expect(continued).toBe(1);
});
