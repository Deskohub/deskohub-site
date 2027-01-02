/** Order ids for the subscription card replacement flow. */
export const isUnlimitedRenewalCardReplacementOrderId = (orderId: string) =>
  orderId.startsWith("dhswap");
