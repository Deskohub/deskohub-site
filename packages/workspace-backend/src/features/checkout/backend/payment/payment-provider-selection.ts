import { NEXI_FALLBACK_ELIGIBLE_FAILURE_CODE } from "@deskohub/workspace-domain/features/checkout/payment-fallback";
import { isEndedUnpaidPaymentState } from "@deskohub/workspace-domain/features/order/order";
import { isSyntheticE2EEmailRecipient } from "../../../account/auth/magic-link-policy";
import type {
  PaymentCustomer,
  PaymentProvider,
  PaymentProviderMode,
  RetriedPaymentAttempt,
} from "./payment-provider";

export const selectCheckoutPaymentProvider = (
  mode: PaymentProviderMode,
  customer: PaymentCustomer,
  retriedAttempt?: RetriedPaymentAttempt
): PaymentProvider => {
  if (mode === "mock") return "mock";
  if (
    mode === "fallback" &&
    customer.email &&
    isSyntheticE2EEmailRecipient(customer.email) &&
    retriedAttempt?.provider === "nexi" &&
    isEndedUnpaidPaymentState(retriedAttempt.state) &&
    retriedAttempt.failureCode === NEXI_FALLBACK_ELIGIBLE_FAILURE_CODE
  ) {
    return "mock";
  }
  return "nexi";
};
