import { describe, expect, test } from "bun:test";
import { customerAgentClientIdSchema } from "@deskohub/workspace-domain/features/account/customer-agent-client";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { getOrderPaymentMethods } from "./order-payment-methods";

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
