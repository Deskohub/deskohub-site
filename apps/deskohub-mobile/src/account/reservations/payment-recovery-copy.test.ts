import { expect, test } from "bun:test";
import { CustomerPaymentRetryRefusedReason } from "@deskohub/workspace-customer-api";
import { paymentRetryRefusalMessage } from "./payment-recovery-copy";

test.each([...CustomerPaymentRetryRefusedReason.literals])(
  "a refused retry (%s) has something to tell the customer",
  (reason) => {
    expect(paymentRetryRefusalMessage(reason, "en-US")).not.toBe("");
  }
);
