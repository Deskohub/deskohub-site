/** The providers that take card payments: Nexi, and the mock on previews. */
export const cardPaymentProviders = ["nexi", "mock"] as const;

export type PaymentProvider = (typeof cardPaymentProviders)[number];

export const isCardPaymentProvider = (
  provider: string
): provider is PaymentProvider =>
  cardPaymentProviders.some((card) => card === provider);
