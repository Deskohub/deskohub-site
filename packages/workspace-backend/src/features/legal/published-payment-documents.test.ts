import { expect, test } from "bun:test";
import { Effect } from "effect";
import { PaymentSubmitDocuments } from "../checkout/backend/checkout/payment-submit-documents";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "../passes/backend/cowork-unlimited-auto-renewal-release-gate";
import {
  getPublishedPaymentDocuments,
  publishedPaymentDocuments,
} from "./published-payment-documents";

test("published payment documents follow the renewal release gate on every read", async () => {
  let renewalOpen = false;
  const terms = publishedPaymentDocuments(
    CoworkUnlimitedAutoRenewalReleaseGate.fromEvaluation(
      Effect.sync(() => renewalOpen)
    )
  );
  const expected = (enabled: boolean) =>
    getPublishedPaymentDocuments("en-US", enabled);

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
