import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { Effect, Layer } from "effect";
import { PaymentSubmitDocuments } from "../../checkout/backend/checkout/payment-submit-documents";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "./cowork-unlimited-auto-renewal-release-gate";
import { passCheckoutTerms, passPaymentTerms } from "./pass-payment-terms";

test("pass payment terms follow the renewal release gate on every read", async () => {
  let renewalOpen = false;
  const terms = passPaymentTerms(
    CoworkUnlimitedAutoRenewalReleaseGate.fromEvaluation(
      Effect.sync(() => renewalOpen)
    )
  );
  const read = Effect.gen(function* () {
    return yield* (yield* PaymentSubmitDocuments).forLocale("en-US");
  }).pipe(Effect.provide(Layer.fresh(terms)));
  const expected = (enabled: boolean) => {
    const documents = passCheckoutTerms(enabled).find(
      ({ locale }) => locale === "en-US"
    );
    assert(documents);
    return documents;
  };

  expect(await Effect.runPromise(read)).toEqual(expected(false));
  renewalOpen = true;
  const opened = await Effect.runPromise(read);
  expect(opened).toEqual(expected(true));
  // A payment accepted under the closed-gate terms no longer matches.
  expect(opened.termsAndConditions.hash).not.toBe(
    expected(false).termsAndConditions.hash
  );
});
