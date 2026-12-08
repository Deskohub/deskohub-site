import { afterAll, afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { m } from "@/features/i18n";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

registerWorkspaceComponentTestEnv();

const { BillingScreen } = await import("./billing-screen");

afterEach(cleanup);
afterAll(unregisterWorkspaceComponentTestEnv);

const en = { locale: "en-US" } as const;

const followsInDocument = (earlier: Node, later: Node) =>
  (earlier.compareDocumentPosition(later) &
    Node.DOCUMENT_POSITION_FOLLOWING) !==
  0;

test("places the payment methods above the billing details, divided by a rule", () => {
  const view = render(
    <BillingScreen
      locale="en-US"
      paymentMethods={<section data-slot="payment-methods-fixture" />}
    >
      <form data-slot="billing-form-fixture" />
    </BillingScreen>
  );
  const paymentMethods = view.container.querySelector(
    '[data-slot="payment-methods-fixture"]'
  );
  const rule = view.container.querySelector("hr");
  const billingDetails = view.getByRole("heading", {
    name: m.accountBillingDetailsTitle({}, en),
  });

  if (paymentMethods === null || rule === null) {
    throw new Error("Expected the payment methods and their divider");
  }
  expect(followsInDocument(paymentMethods, rule)).toBe(true);
  expect(followsInDocument(rule, billingDetails)).toBe(true);
  expect(
    view.container.querySelector('[data-slot="billing-form-fixture"]')
  ).toBeTruthy();
});

test("shows only the billing details without payment methods", () => {
  const view = render(
    <BillingScreen locale="en-US">
      <form data-slot="billing-form-fixture" />
    </BillingScreen>
  );

  expect(
    view.getByRole("heading", { name: m.accountBillingDetailsTitle({}, en) })
  ).toBeTruthy();
  expect(view.container.querySelector("hr")).toBeNull();
  expect(
    view.queryByText(m.accountBillingPaymentMethodsTitle({}, en))
  ).toBeNull();
  expect(
    view.queryByRole("button", {
      name: m.accountBillingAddPaymentCard({}, en),
    })
  ).toBeNull();
});
