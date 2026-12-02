import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { Effect } from "effect";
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
  const expected = (enabled: boolean) => {
    const documents = passCheckoutTerms(enabled).find(
      ({ locale }) => locale === "en-US"
    );
    assert(documents);
    return documents;
  };

  const [closed, opened] = await Effect.runPromise(
    Effect.gen(function* () {
      const documents = yield* PaymentSubmitDocuments;
      const closed = yield* documents.forLocale("en-US");
      renewalOpen = true;
      return [closed, yield* documents.forLocale("en-US")] as const;
    }).pipe(Effect.provide(terms))
  );
  expect(closed).toEqual(expected(false));
  expect(opened).toEqual(expected(true));
  // A payment accepted under the closed-gate terms no longer matches.
  expect(opened.termsAndConditions.hash).not.toBe(
    closed.termsAndConditions.hash
  );
});
