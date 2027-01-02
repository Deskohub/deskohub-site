import { expect, test } from "bun:test";
import { getInvoiceDeliveryProgress } from "./invoice-delivery-progress";

const sent = { customer: "accepted", internal: "accepted" } as const;
const live = { cancellation: null, delivery: sent, needsAttention: false };

test("an invoice is sent once both emails were accepted", () => {
  expect(getInvoiceDeliveryProgress(live)).toBe("sent");
  expect(
    getInvoiceDeliveryProgress({
      ...live,
      delivery: { ...sent, internal: "processing" },
    })
  ).toBe("sending");
});

test("a cancelled invoice follows its notices, where one not owed is done", () => {
  expect(
    getInvoiceDeliveryProgress({
      ...live,
      delivery: { customer: "missing", internal: "missing" },
      cancellation: {
        notices: { customer: "not_owed", internal: "accepted" },
      },
    })
  ).toBe("sent");
});

test("anything staff have to send again comes first", () => {
  expect(getInvoiceDeliveryProgress({ ...live, needsAttention: true })).toBe(
    "needs_attention"
  );
});
