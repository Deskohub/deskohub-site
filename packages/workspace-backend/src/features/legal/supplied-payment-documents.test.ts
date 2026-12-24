import { expect, test } from "bun:test";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { Effect } from "effect";
import { PaymentSubmitDocuments } from "../checkout/backend/checkout/payment-submit-documents";
import { getPublishedPaymentDocuments } from "./published-payment-documents";
import { suppliedPaymentDocuments } from "./supplied-payment-documents";

const accepted = (
  shown: ReturnType<typeof getPublishedPaymentDocuments>,
  released: boolean,
  locale: Locale = shown.locale
) =>
  Effect.runPromise(
    PaymentSubmitDocuments.pipe(
      Effect.flatMap((documents) => documents.forLocale(locale)),
      Effect.provide(suppliedPaymentDocuments([shown], released))
    )
  );

test("offers automatic renewal only while it is released and the shown terms cover it", async () => {
  const withRenewal = getPublishedPaymentDocuments("en-US", true);
  const withoutRenewal = getPublishedPaymentDocuments("en-US", false);
  const offered = async (...input: Parameters<typeof accepted>) =>
    (await accepted(...input)).unlimitedAutoRenewalOffered;

  expect(await offered(withRenewal, true)).toBe(true);
  expect(await offered(withRenewal, false)).toBe(false);
  expect(await offered(withoutRenewal, true)).toBe(false);
  expect(
    await offered(
      { ...withoutRenewal, unlimitedAutoRenewalOffered: true },
      true
    )
  ).toBe(false);
});

test("never offers automatic renewal in a language without its terms", async () => {
  const shown = getPublishedPaymentDocuments("de-DE", true);
  expect((await accepted(shown, true)).unlimitedAutoRenewalOffered).toBe(false);
});

test("accepts the shown documents, including a version of another release", async () => {
  const shown = {
    ...getPublishedPaymentDocuments("cs-CZ", true),
    termsAndConditions: { path: "/cs-CZ/terms", hash: "b".repeat(64) },
  };
  expect(await accepted(shown, true)).toEqual({
    ...shown,
    unlimitedAutoRenewalOffered: true,
  });
});
