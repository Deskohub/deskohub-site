import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { m } from "@/features/i18n";
import { orderIdSchema } from "@/features/order";
import { formatMoney } from "@/shared/money/money";
import { workspaceRouterRefresh } from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { formatPlainDate } from "@/shared/utils/date-time-format";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import type { EntryPackStatus } from "../backend/entry-pack-status";
import { getUnlimitedAccessPath } from "../routes";
import { EntryPackStatusPage } from "./entry-pack-status-page";

type PaidStatus = Extract<EntryPackStatus, { status: "paid"; gift: false }>;

const locale = "en-US" as const;
const orderId = orderIdSchema.make("11111111-1111-4111-8111-111111111111");
const today = plainDateStringSchema.make("2026-12-01");
const paidAt = Temporal.Instant.from("2026-12-01T10:00:00Z");
const nextRenewalOn = plainDateStringSchema.make("2026-12-31");
const renewalAmount = { value: 350_000, exponent: 2, currency: "CZK" as const };

const makePaidUnlimitedStatus = ({
  validFrom,
  validUntil,
  withAutoRenewal,
}: {
  readonly validFrom: string;
  readonly validUntil: string;
  readonly withAutoRenewal: boolean;
}): PaidStatus => ({
  status: "paid",
  orderId,
  tier: "open-space",
  entryCount: null,
  paidAt,
  validFrom: plainDateStringSchema.make(validFrom),
  validUntil: plainDateStringSchema.make(validUntil),
  gift: false,
  ...(withAutoRenewal && {
    autoRenewal: {
      nextRenewalOn,
      amount: renewalAmount,
    },
  }),
});

const renderStatus = (status: PaidStatus) =>
  renderToStaticMarkup(
    <EntryPackStatusPage
      allowPurchaseContinuation={false}
      locale={locale}
      presentation="modal"
      status={status}
      today={today}
    />
  );

describe("EntryPackStatusPage paid Unlimited passes", () => {
  const expectedPlan = m.accountUnlimitedAutoRenewalPlan(
    {
      date: formatPlainDate({
        date: Temporal.PlainDate.from(nextRenewalOn),
        locale,
      }),
      amount: formatMoney(renewalAmount, locale),
    },
    { locale }
  );
  const expectedManageLabel = m.unlimitedPassStatusManageAutoRenewal(
    {},
    { locale }
  );
  const expectedOpenAccess = m.unlimitedPassOpenAccess({}, { locale });
  const expectedViewDetails = m.unlimitedPassViewDetails({}, { locale });
  const expectedAccessHref = getUnlimitedAccessPath(locale, orderId);

  test("shows active auto-renewal summary, Account Passes link, and today's code CTA for an active pass with auto-renewal", () => {
    const html = renderStatus(
      makePaidUnlimitedStatus({
        validFrom: "2026-12-01",
        validUntil: "2026-12-31",
        withAutoRenewal: true,
      })
    );

    expect(html).toContain(m.accountUnlimitedAutoRenewalTitle({}, { locale }));
    expect(html).toContain(expectedPlan);
    expect(html).toContain(`href="/${locale}/account/passes"`);
    expect(html).toContain(expectedManageLabel);
    expect(html).toContain(`href="${expectedAccessHref}"`);
    expect(html).toContain(expectedOpenAccess);
    expect(html).not.toContain(expectedViewDetails);
  });

  test("omits auto-renewal summary and shows today's code CTA for an active pass without auto-renewal", () => {
    const html = renderStatus(
      makePaidUnlimitedStatus({
        validFrom: "2026-12-01",
        validUntil: "2026-12-31",
        withAutoRenewal: false,
      })
    );

    expect(html).not.toContain(
      m.accountUnlimitedAutoRenewalTitle({}, { locale })
    );
    expect(html).not.toContain(`href="/${locale}/account/passes"`);
    expect(html).toContain(`href="${expectedAccessHref}"`);
    expect(html).toContain(expectedOpenAccess);
    expect(html).not.toContain(expectedViewDetails);
  });

  test("shows active auto-renewal summary and future-dated details CTA before validFrom", () => {
    const html = renderStatus(
      makePaidUnlimitedStatus({
        validFrom: "2026-12-05",
        validUntil: "2027-01-04",
        withAutoRenewal: true,
      })
    );

    expect(html).toContain(m.accountUnlimitedAutoRenewalTitle({}, { locale }));
    expect(html).toContain(expectedPlan);
    expect(html).toContain(`href="/${locale}/account/passes"`);
    expect(html).toContain(expectedManageLabel);
    expect(html).toContain(`href="${expectedAccessHref}"`);
    expect(html).toContain(expectedViewDetails);
    expect(html).not.toContain(expectedOpenAccess);
  });

  test("omits auto-renewal summary and shows future-dated details CTA before validFrom without auto-renewal", () => {
    const html = renderStatus(
      makePaidUnlimitedStatus({
        validFrom: "2026-12-05",
        validUntil: "2027-01-04",
        withAutoRenewal: false,
      })
    );

    expect(html).not.toContain(
      m.accountUnlimitedAutoRenewalTitle({}, { locale })
    );
    expect(html).not.toContain(`href="/${locale}/account/passes"`);
    expect(html).toContain(`href="${expectedAccessHref}"`);
    expect(html).toContain(expectedViewDetails);
    expect(html).not.toContain(expectedOpenAccess);
  });
});

describe("EntryPackStatusPage after a failed payment", () => {
  beforeAll(() => registerWorkspaceComponentTestEnv());
  beforeEach(() => {
    jest.useFakeTimers();
    workspaceRouterRefresh.mockClear();
  });
  afterEach(() => {
    cleanup();
    jest.useRealTimers();
  });
  afterAll(() => unregisterWorkspaceComponentTestEnv());

  test.each([
    ["keeps refreshing while the payment page is open", true, 1],
    ["stops once the payment page closed", false, 0],
  ] as const)("%s", (_, paymentPageOpen, refreshes) => {
    render(
      <EntryPackStatusPage
        allowPurchaseContinuation
        locale={locale}
        presentation="modal"
        status={{
          status: "failed",
          orderId,
          tier: "open-space",
          entryCount: 5,
          ...(paymentPageOpen && { paymentPageOpen }),
        }}
        today={today}
      />
    );

    act(() => jest.advanceTimersByTime(2000));
    expect(workspaceRouterRefresh).toHaveBeenCalledTimes(refreshes);
  });
});
