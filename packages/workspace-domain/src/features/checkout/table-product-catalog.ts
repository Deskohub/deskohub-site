import { currencyCZK } from "../../shared/money/currencies";

export const getTableBaseAmount = (seats: number) =>
  currencyCZK(10_000 * seats);

export const getTableUsageAmount = (_seats: number, _durationMinutes: number) =>
  currencyCZK(0);
