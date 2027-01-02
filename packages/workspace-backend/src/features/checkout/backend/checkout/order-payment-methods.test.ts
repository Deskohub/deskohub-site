import { describe, expect, test } from "bun:test";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { customerAgentClientIdSchema } from "@deskohub/workspace-domain/features/account/customer-agent-client";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import {
  getOrderPaymentMethods,
  getSavedCardPayer,
} from "./order-payment-methods";

type Order = Parameters<typeof getOrderPaymentMethods>[0];

const agent = customerAgentClientIdSchema.make("https://agent.example/client");
const active = paymentAttemptIdSchema.make("active-attempt");
const paysAgain = {
  binding: "order",
  retriedAttemptId: paymentAttemptIdSchema.make("retried-attempt"),
} as const;

const methodsOf = ({
  reservation,
  state,
  total,
}: {
  readonly reservation?: Partial<Order["reservation"]>;
  readonly state?: Partial<Order["state"]>;
  readonly total?: Partial<Order["total"]>;
}) =>
  getOrderPaymentMethods({
    reservation: {
      activePaymentAttemptId: null,
      agentClientId: null,
      ...reservation,
    },
    state: { quote: {}, ...state },
    total: { value: 29_000, exponent: 2, currency: "CZK", ...total },
  });

describe("getOrderPaymentMethods", () => {
  test.each([
    { order: "a first payment", input: {}, qr: true, savedCard: true },
    {
      order: "a free order",
      input: { total: { value: 0 } },
      qr: false,
      savedCard: false,
    },
    {
      order: "another currency",
      input: { total: { currency: "EUR" } },
      qr: false,
      savedCard: true,
    },
    {
      order: "an Entry pack's add-ons",
      input: { state: { quote: { entryPack: {} } } },
      qr: false,
      savedCard: true,
    },
    {
      order: "an agent's booking",
      input: { reservation: { agentClientId: agent } },
      qr: false,
      savedCard: false,
    },
    {
      order: "an agent's booking paid again",
      input: { reservation: { agentClientId: agent }, state: paysAgain },
      qr: false,
      savedCard: false,
    },
    {
      // The other method stays open until the shared payment window ends.
      order: "a payment under way",
      input: { reservation: { activePaymentAttemptId: active } },
      qr: true,
      savedCard: false,
    },
    {
      order: "an order paid again",
      input: { state: paysAgain },
      qr: false,
      savedCard: true,
    },
  ])("$order: QR $qr, saved card $savedCard", ({ input, qr, savedCard }) => {
    expect(methodsOf(input)).toEqual({
      qr,
      savedCard,
    });
  });
});

describe("getSavedCardPayer", () => {
  const author = customerAccountIdSchema.make("author");
  const acceptedTotal = {
    value: 29_000,
    exponent: 2,
    currency: "CZK",
  } as const;
  const reservation = {
    activePaymentAttemptId: null,
    agentClientId: null,
    authorAccountId: author,
  };
  const state = { quote: {}, acceptedTotal };

  test("is the author of an order that takes a saved card", () => {
    expect(getSavedCardPayer({ reservation, state })).toBe(author);
  });

  test.each([
    {
      order: "without an author",
      reservation: { ...reservation, authorAccountId: null },
      state,
    },
    {
      order: "with a changed price to review",
      reservation,
      state: { ...state, changedKeys: { sectionKeys: [], itemKeys: [] } },
    },
    {
      order: "that takes no saved card",
      reservation: { ...reservation, agentClientId: agent },
      state,
    },
  ])("is nobody for an order $order", ({ order: _order, ...input }) => {
    expect(getSavedCardPayer(input)).toBeUndefined();
  });
});
