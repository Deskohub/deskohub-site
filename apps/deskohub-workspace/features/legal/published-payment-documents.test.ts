import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import {
  isCurrentPaymentSubmitAcceptance,
  listPaymentSubmitDocuments,
  makePaymentSubmitDocumentEvidence,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import { getPublishedPaymentDocuments } from "@deskohub/workspace-backend/features/legal/published-payment-documents";
import { Schema } from "effect";
import { legalEvidenceMapSchema } from "@/features/checkout/legal-evidence";
import { getLegalDocumentVersion } from "./document-version";

const termsHash =
  "f3f7b3b12313833bbbedad6e1db25bc3a786515e8f991efa1587508093632abc";
const operatingRulesHash =
  "e69886ff907b73eae138a3675b4ae72f32827fdc335c7dc5133830bc388b3d44";
const acceptedAt = "2026-12-02T10:00:00Z";

// The payment evidence stored for the published documents.
const expectedEvidence = (earlyPerformanceConsent: boolean) =>
  Schema.decodeUnknownSync(legalEvidenceMapSchema, {
    onExcessProperty: "error",
  })({
    [termsHash]: {
      documentKey: "termsAndConditions",
      documentHash: termsHash,
      accepted: true,
      acceptedAt,
      locale: "en-US",
      source: "payment_submit",
      document: {
        path: "/en-US/terms-and-conditions",
        hash: termsHash,
        hashAlgorithm: "sha256",
      },
      acknowledgements: earlyPerformanceConsent
        ? { earlyPerformanceConsent: true }
        : undefined,
    },
    [operatingRulesHash]: {
      documentKey: "operatingRules",
      documentHash: operatingRulesHash,
      accepted: true,
      acceptedAt,
      locale: "en-US",
      source: "payment_submit",
      document: {
        path: "/en-US/operating-rules",
        hash: operatingRulesHash,
        hashAlgorithm: "sha256",
      },
    },
  });

describe("payment evidence", () => {
  test.each([true, false])(
    "records the accepted terms and operating rules with early-performance consent %p",
    (earlyPerformanceConsent) => {
      const evidence = makePaymentSubmitDocumentEvidence(
        getPublishedPaymentDocuments("en-US", false),
        {
          locale: "en-US",
          acceptedAt,
          earlyPerformanceConsent,
        }
      );

      const expected = expectedEvidence(earlyPerformanceConsent);
      expect(evidence).toStrictEqual(expected);
      expect(JSON.stringify(evidence)).toBe(JSON.stringify(expected));
      expect(Object.keys(evidence)).toEqual([termsHash, operatingRulesHash]);
      expect(
        Object.values(evidence).map(({ documentKey }) => documentKey)
      ).toEqual(["termsAndConditions", "operatingRules"]);
    }
  );

  test("carries early-performance consent on the terms record only", () => {
    const evidence = makePaymentSubmitDocumentEvidence(
      getPublishedPaymentDocuments("cs-CZ", false),
      {
        locale: "cs-CZ",
        acceptedAt,
        earlyPerformanceConsent: true,
      }
    );

    expect(
      Object.values(evidence).map(({ documentKey, acknowledgements }) => [
        documentKey,
        acknowledgements,
      ])
    ).toEqual([
      ["termsAndConditions", { earlyPerformanceConsent: true }],
      ["operatingRules", undefined],
    ]);
  });
});

describe("listed payment documents", () => {
  test("lists the documents a payment submission accepts, as its evidence records them", () => {
    const documents = listPaymentSubmitDocuments(
      getPublishedPaymentDocuments("en-US", false)
    );
    const evidence = makePaymentSubmitDocumentEvidence(
      getPublishedPaymentDocuments("en-US", false),
      {
        locale: "en-US",
        acceptedAt,
        earlyPerformanceConsent: false,
      }
    );

    expect(documents).toEqual([
      {
        key: "terms-and-conditions",
        path: "/en-US/terms-and-conditions",
        hash: termsHash,
        hashAlgorithm: "sha256",
      },
      {
        key: "operating-rules",
        path: "/en-US/operating-rules",
        hash: operatingRulesHash,
        hashAlgorithm: "sha256",
      },
    ]);
    expect(documents.map(({ key: _key, ...document }) => document)).toEqual(
      Object.values(evidence).map(({ document }) => document)
    );
  });

  test("lists each locale's own published documents", () => {
    expect(
      listPaymentSubmitDocuments(getPublishedPaymentDocuments("cs-CZ", false))
    ).toEqual([
      expect.objectContaining({
        key: "terms-and-conditions",
        path: "/cs-CZ/terms-and-conditions",
        hash: getLegalDocumentVersion("cs-CZ", "terms-and-conditions"),
      }),
      expect.objectContaining({
        key: "operating-rules",
        path: "/cs-CZ/operating-rules",
        hash: getLegalDocumentVersion("cs-CZ", "operating-rules"),
      }),
    ]);
  });
});

describe("payment document acceptance", () => {
  const current = [
    { key: "terms-and-conditions", hash: termsHash },
    { key: "operating-rules", hash: operatingRulesHash },
  ];

  test.each([
    ["the current documents", current],
    ["the current documents in another order", [...current].reverse()],
  ])("accepts %s", (_case, accepted) => {
    expect(
      isCurrentPaymentSubmitAcceptance(
        getPublishedPaymentDocuments("en-US", false),
        accepted
      )
    ).toBe(true);
  });

  test.each([
    ["nothing", []],
    ["only the terms", current.slice(0, 1)],
    [
      "a superseded terms version",
      [
        {
          key: "terms-and-conditions",
          hash: "d56d9e83196b802aee01393512cff46d0fef6e01449c72b229db535b0bf095c6",
        },
        current[1],
      ],
    ],
    [
      "the previous membership branch's published documents",
      [
        {
          key: "terms-and-conditions",
          hash: "dc2faf8fc56123b6349d4acea6f59a94f45f71359e54962ce7eb9ec5e9acc08d",
        },
        {
          key: "operating-rules",
          hash: "05cefdd98d32159cfce228b230931f9cc257643d90f83f327589732476c8ba56",
        },
      ],
    ],
    [
      "the Team Table terms before membership wording was integrated",
      [
        {
          key: "terms-and-conditions",
          hash: "9298a95d5fe754a935449cba7c97303412caafc1f180af96da5781b2ea93dcfb",
        },
        current[1],
      ],
    ],
    [
      "one document twice",
      [current[0], { key: "terms-and-conditions", hash: termsHash }],
    ],
    [
      "an extra document",
      [...current, { key: "privacy-policy", hash: termsHash }],
    ],
    [
      "another document in place of the operating rules",
      [current[0], { key: "privacy-policy", hash: operatingRulesHash }],
    ],
    [
      "the hashes swapped between the documents",
      [
        { key: "terms-and-conditions", hash: operatingRulesHash },
        { key: "operating-rules", hash: termsHash },
      ],
    ],
  ])("refuses %s", (_case, accepted) => {
    expect(
      isCurrentPaymentSubmitAcceptance(
        getPublishedPaymentDocuments("en-US", false),
        accepted
      )
    ).toBe(false);
  });

  test("checks the documents of the submitted locale", () => {
    expect(
      isCurrentPaymentSubmitAcceptance(
        getPublishedPaymentDocuments("cs-CZ", false),
        current
      )
    ).toBe(false);
    expect(
      isCurrentPaymentSubmitAcceptance(
        getPublishedPaymentDocuments("cs-CZ", false),
        listPaymentSubmitDocuments(getPublishedPaymentDocuments("cs-CZ", false))
      )
    ).toBe(true);
  });
});
