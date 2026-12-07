import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { RpcSerialization } from "effect/rpc";
import { readAccountDataExportBaseline } from "../fixtures/account-data-export-baseline";
import { AccountDataExportSnapshot } from "./account-data-export";

const firstContractSections = {
  "identity.json": { accountId: "synthetic-account" },
  "dotypos-profile.json": null,
  "reservation-history.json": [],
  "workspace-reservations.json": [],
  "payments.json": { payments: [], latePaymentRecoveries: [] },
  "discount-applications.json": [],
  "invoices.json": { invoices: [], customerEmailDeliveries: [] },
  "consents.json": { marketingConsent: null, legalEvidenceEvents: [] },
  "access-grants.json": { accessGrants: [] },
  "withdrawals.json": [],
};

/** A snapshot with every section and document a later backend sends. */
const snapshot = {
  generatedAt: "2099-03-04T05:06:07Z",
  sections: {
    ...firstContractSections,
    "passkeys.json": [{ name: "Synthetic key", provider: null }],
    "connected-assistants.json": [],
  },
  documents: [
    {
      path: "invoices/WS-FV-2099-000001.pdf",
      // Bytes no text encoding would keep.
      content: Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x80]),
    },
  ],
};

const codec = Effect.runSync(
  Effect.map(RpcSerialization.RpcSerialization, ({ codecFor }) => ({
    encode: Schema.encodeUnknownSync(codecFor(AccountDataExportSnapshot)),
    decode: Schema.decodeUnknownSync(codecFor(AccountDataExportSnapshot)),
  })).pipe(Effect.provide(RpcSerialization.layerSchemaBinary()))
);

describe("AccountDataExport.snapshot over SchemaBinary", () => {
  test("carries the newer sections and the PDF bytes unchanged", () => {
    const decoded = codec.decode(codec.encode(snapshot));

    expect(decoded).toEqual(snapshot);
    expect(decoded.documents?.[0]?.content).toBeInstanceOf(Uint8Array);
  });

  test("still decodes for a website of the first contract, which ignores the additions", () => {
    const bytes = codec.encode(snapshot);
    if (!(bytes instanceof Uint8Array)) {
      throw new Error("Expected a binary encoding");
    }

    expect(
      readAccountDataExportBaseline(
        "AccountDataExport.snapshot",
        "success",
        bytes
      )
    ).toEqual({
      generatedAt: snapshot.generatedAt,
      sections: firstContractSections,
    });
  });

  test("decodes an answer of the first contract with the additions absent", () => {
    const decoded = codec.decode(
      codec.encode({
        generatedAt: snapshot.generatedAt,
        sections: firstContractSections,
      })
    );

    expect(decoded.documents).toBeUndefined();
    expect(decoded.sections["passkeys.json"]).toBeUndefined();
  });
});
