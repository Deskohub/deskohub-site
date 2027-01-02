import { expect, test } from "bun:test";
import { formatInvoiceNumber, getInvoiceNumberSearchParts } from "./invoice";

const finds = (search: string, sequence: number) =>
  getInvoiceNumberSearchParts(search).some((part) =>
    formatInvoiceNumber({ year: 2026, sequence }).includes(part)
  );

test.each(["42", "2026-42", "2026/42", "WS-FV-2026-42", "2026-000042"])(
  "%s finds invoice 42 of 2026",
  (search) => {
    expect(finds(search, 42)).toBe(true);
  }
);

test("a number still being typed finds what it starts, and a whole one nothing else", () => {
  expect(finds("2026-0000", 42)).toBe(true);
  expect(finds("2026-42", 421)).toBe(false);
  expect(finds("2025-42", 42)).toBe(false);
});
