export const providerOrderAbandonmentTimeoutMinutes = 30;

/** How long a payment left unfinished at the bank keeps its unpaid hold. */
const unfinishedBankStepTimeoutHours = 24;

type ProviderOrderAmounts = {
  readonly authorizedAmount?: string;
  readonly capturedAmount?: string;
};

type ProviderOrderState = ProviderOrderAmounts & {
  readonly operationCount: number;
};

const isAbsentOrZeroProviderAmount = (value: string | undefined) =>
  value === undefined || /^0+(?:\.0+)?$/.test(value.trim());

/** Whether the provider reports money authorized or captured for the order. */
export const hasProviderPaymentMoney = (order: ProviderOrderAmounts) =>
  !isAbsentOrZeroProviderAmount(order.authorizedAmount) ||
  !isAbsentOrZeroProviderAmount(order.capturedAmount);

export const hasProviderPaymentActivity = (order: ProviderOrderState) =>
  order.operationCount > 0 || hasProviderPaymentMoney(order);

export const getProviderOrderAbandonmentCutoff = (
  providerOrderCreatedAt: Temporal.Instant
) =>
  providerOrderCreatedAt.add({
    minutes: providerOrderAbandonmentTimeoutMinutes,
  });

type PaymentAttemptTimes = {
  readonly providerOrderCreatedAt: Temporal.Instant | null;
  readonly createdAt: Temporal.Instant;
};

/**
 * When a payment attempt's local abandonment window ends. An attempt stored
 * without its provider order's creation time counts from its own creation,
 * which came first.
 */
export const getPaymentAttemptAbandonmentCutoff = (
  attempt: PaymentAttemptTimes
) =>
  getProviderOrderAbandonmentCutoff(
    attempt.providerOrderCreatedAt ?? attempt.createdAt
  );

/** When an attempt the bank neither confirmed nor refused stops holding its spot. */
export const getUnfinishedBankStepCutoff = (attempt: PaymentAttemptTimes) =>
  (attempt.providerOrderCreatedAt ?? attempt.createdAt).add({
    hours: unfinishedBankStepTimeoutHours,
  });

type ProviderOrderAbandonmentInput = {
  readonly checkedAt: Temporal.Instant | undefined;
  readonly providerOrderCreatedAt: Temporal.Instant | null;
  readonly order: ProviderOrderState;
};

/** Like `getProviderOrderAbandonmentState`, with a deferral's cutoff. */
export const getProviderOrderAbandonment = (
  input: ProviderOrderAbandonmentInput
):
  | { readonly state: "abandoned" }
  | { readonly state: "deferred"; readonly cutoff: Temporal.Instant }
  | { readonly state: "not_empty" } => {
  if (
    hasProviderPaymentActivity(input.order) ||
    !input.checkedAt ||
    !input.providerOrderCreatedAt
  ) {
    return { state: "not_empty" };
  }

  const cutoff = getProviderOrderAbandonmentCutoff(
    input.providerOrderCreatedAt
  );
  return Temporal.Instant.compare(input.checkedAt, cutoff) < 0
    ? { state: "deferred", cutoff }
    : { state: "abandoned" };
};

export const getProviderOrderAbandonmentState = (
  input: ProviderOrderAbandonmentInput
): "abandoned" | "deferred" | "not_empty" =>
  getProviderOrderAbandonment(input).state;
