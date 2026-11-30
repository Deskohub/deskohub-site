import { expect, test } from "bun:test";
import {
  isCurrentPaymentSubmitAcceptance,
  makePaymentSubmitDocumentEvidence,
} from "./payment-submit-documents";

const documents = {
  termsAndConditions: { path: "/cs-CZ/terms", hash: "a".repeat(64) },
  operatingRules: { path: "/cs-CZ/rules", hash: "b".repeat(64) },
  unlimitedAutoRenewalOffered: true,
};

test("accepts exactly the current terms and operating rules", () => {
  const current = [
    { key: "terms-and-conditions", hash: "a".repeat(64) },
    { key: "operating-rules", hash: "b".repeat(64) },
  ];
  expect(isCurrentPaymentSubmitAcceptance(documents, current)).toBe(true);
  expect(isCurrentPaymentSubmitAcceptance(documents, current.slice(0, 1))).toBe(
    false
  );
  expect(
    isCurrentPaymentSubmitAcceptance(documents, [
      current[0] ?? { key: "", hash: "" },
      { key: "operating-rules", hash: "c".repeat(64) },
    ])
  ).toBe(false);
  expect(
    isCurrentPaymentSubmitAcceptance(documents, [...current, ...current])
  ).toBe(false);
});

test("records the supplied documents as the accepted versions", () => {
  const evidence = makePaymentSubmitDocumentEvidence(documents, {
    locale: "cs-CZ",
    acceptedAt: "2026-06-10T08:00:00Z",
    earlyPerformanceConsent: true,
    entryPackEarlyStartRequested: true,
  });
  expect(Object.keys(evidence).sort()).toEqual(
    ["a".repeat(64), "b".repeat(64)].sort()
  );
  expect(evidence["a".repeat(64)]?.document).toEqual({
    path: "/cs-CZ/terms",
    hash: "a".repeat(64),
    hashAlgorithm: "sha256",
  });
});
