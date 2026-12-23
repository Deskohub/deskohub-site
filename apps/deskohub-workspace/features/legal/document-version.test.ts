import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import type { Locale } from "@/features/i18n";
import { hashLegalDocument } from "./canonical-document";
import { getLegalDocument } from "./content";
import { getLegalDocumentVersion } from "./document-version";
import type { LegalDocumentKey } from "./legal-document-summaries";

// Versions of the published documents. Stored consents and legal evidence
// record them, so a change here must come from an intended document change.
const publishedDocuments: ReadonlyArray<{
  readonly locale: Locale;
  readonly documentKey: LegalDocumentKey;
  readonly version: string;
}> = [
  {
    locale: "en-US",
    documentKey: "terms-and-conditions",
    version: "f3f7b3b12313833bbbedad6e1db25bc3a786515e8f991efa1587508093632abc",
  },
  {
    locale: "en-US",
    documentKey: "operating-rules",
    version: "e69886ff907b73eae138a3675b4ae72f32827fdc335c7dc5133830bc388b3d44",
  },
  {
    locale: "en-US",
    documentKey: "privacy-policy",
    version: "9d6edca33314907c3006c3cefa7b563baa188267cd66992c41c9734b52f6c4b6",
  },
  {
    locale: "en-US",
    documentKey: "marketing-communications",
    version: "3aa139f0b2a187e4d7bd7e488174b03c8e43b4a893d221b8527ed8e58db31653",
  },
  {
    locale: "en-US",
    documentKey: "cookie-policy",
    version: "2f705c21210f6fc44919ba388ddf4456abad86fa88dee41a25d87df7c0f42033",
  },
  {
    locale: "cs-CZ",
    documentKey: "terms-and-conditions",
    version: "ef50e0324dc52d500cc180f4ed07ab309bd13d1367fd9efe52a9d9da9bed98a8",
  },
  {
    locale: "cs-CZ",
    documentKey: "operating-rules",
    version: "3379c38394e22f0a2d5f5e4590a40c8b2ed0ea8b27fe85aa3ae1eadae917293f",
  },
  {
    locale: "cs-CZ",
    documentKey: "privacy-policy",
    version: "4e202355efc15f178f13209161273a999c7a1e1b87d9ced9971a5f8a72698054",
  },
  {
    locale: "cs-CZ",
    documentKey: "marketing-communications",
    version: "3bbaa65156c221b8bf97b74a93c11830fb4f73cbbcd5d144932c51d6b71b4cb7",
  },
  {
    locale: "cs-CZ",
    documentKey: "cookie-policy",
    version: "8aa600ff58b9d8d896dbe63f55b98774211ea53d031e8021815916b9b11957b6",
  },
  {
    locale: "de-DE",
    documentKey: "terms-and-conditions",
    version: "02e94bd3ad3e3c520cb6a21a51dd49d68588ca32ea3f21d1ae03419dbc15c19c",
  },
  {
    locale: "de-DE",
    documentKey: "operating-rules",
    version: "02bc84688758e523db81b9297ce1598fa87529ffcc5f44d6782ead0357c5758e",
  },
  {
    locale: "de-DE",
    documentKey: "privacy-policy",
    version: "d4b2eb3a63e290c1a92bad8e715802b6435d28b27f19a0cc69d57dd65149f9d1",
  },
  {
    locale: "de-DE",
    documentKey: "marketing-communications",
    version: "7682c568e3afca420f22c7476bfe1d14eab76fdd668e40f39ef1906c02a1bc77",
  },
  {
    locale: "de-DE",
    documentKey: "cookie-policy",
    version: "c1754e2cda352680810ee0826c73ad6149b37b3d9ce2d89b1c9f7ebef49b3934",
  },
  {
    locale: "uk-UA",
    documentKey: "terms-and-conditions",
    version: "a2632017f2de5c6481ae3b25608ca785727eba77412b1b97922b29ebdb7e071c",
  },
  {
    locale: "uk-UA",
    documentKey: "operating-rules",
    version: "b53d9fa3ddd551b8be5d5ebba54495dfcf5626be00c8958a96750c4365da90c1",
  },
  {
    locale: "uk-UA",
    documentKey: "privacy-policy",
    version: "2469364a938d8288b6cd427c390183aa20710b9f5531065277d078d3d22c8851",
  },
  {
    locale: "uk-UA",
    documentKey: "marketing-communications",
    version: "449dd97773156e2bcea5862a555c36aa61a1dd28965cf0c6ab567a148e8d82d4",
  },
  {
    locale: "uk-UA",
    documentKey: "cookie-policy",
    version: "46d2f95acd2e8de5cd0a4fc0bb62aea6ac9475357228f44d9b071194ced0ed5b",
  },
  {
    locale: "sk-SK",
    documentKey: "terms-and-conditions",
    version: "e0006958ad05be405663659b7e50e88c35704ca7f24d2030c7a009bda051512e",
  },
  {
    locale: "sk-SK",
    documentKey: "operating-rules",
    version: "3eaaa770c5d42b57af4733e4c7de040c848821f7bff680110e1fef9a5c86f743",
  },
  {
    locale: "sk-SK",
    documentKey: "privacy-policy",
    version: "81c51f67a0c683aac26e19085a6ace79cfba7ad6c7b4bdd9a415813b6922a9f6",
  },
  {
    locale: "sk-SK",
    documentKey: "marketing-communications",
    version: "ec36404d497d59aa8eb93b6ae808ac7106098459aadee5450e8c92153696c1aa",
  },
  {
    locale: "sk-SK",
    documentKey: "cookie-policy",
    version: "39dd69f612391cf5f4a62a11de40e45270ce12dd3c59ab98e5811533bd3b561b",
  },
  {
    locale: "vi-VN",
    documentKey: "terms-and-conditions",
    version: "ebe0e91beb5b9e71332caeb6a854ce4ca3f0144c5a7322de522019658a9e0fb1",
  },
  {
    locale: "vi-VN",
    documentKey: "operating-rules",
    version: "7453ce68f1ff7631f8b701198a0ede5dd0d44485a9afef2cc1d3d9fb94ec52ca",
  },
  {
    locale: "vi-VN",
    documentKey: "privacy-policy",
    version: "ad51d4eade2c7b345a81a450e4a0b4031590a149136b20da7fef4f32ac4f7582",
  },
  {
    locale: "vi-VN",
    documentKey: "marketing-communications",
    version: "7a48ca1500301f44bc87fc89fa88b159386cc8e70ec04bf2374c9ea37c2adf44",
  },
  {
    locale: "vi-VN",
    documentKey: "cookie-policy",
    version: "45b40480e12b3e026438562a8263bfb64f5804a257c669e65ce9c85c59deef9e",
  },
  {
    locale: "hi-IN",
    documentKey: "terms-and-conditions",
    version: "adfb44833fb93bc3d58e24dc1df6a0e1b0c146485b41c32d8adbdd35a58473bd",
  },
  {
    locale: "hi-IN",
    documentKey: "operating-rules",
    version: "1d14d4f5332eedc25962fb213b891a4ef45012b3aaa3d5b77d4312786f5904a3",
  },
  {
    locale: "hi-IN",
    documentKey: "privacy-policy",
    version: "7c03bb9ef96dd3da8f93790f537b9785c2604b878af780f030921a71549d0657",
  },
  {
    locale: "hi-IN",
    documentKey: "marketing-communications",
    version: "358888b8c2d137d0ecc28ff406e2267ec833f12f641e18c9380d9620f3ca0882",
  },
  {
    locale: "hi-IN",
    documentKey: "cookie-policy",
    version: "1a1525e0af085f8817a19e2108f592ae8213e6427676c1947a5c3002c9f0b9bb",
  },
];

describe("getLegalDocumentVersion", () => {
  test.each(publishedDocuments)(
    "versions $locale $documentKey by its content hash",
    ({ locale, documentKey, version }) => {
      expect(getLegalDocumentVersion(locale, documentKey)).toBe(version);
      expect(getLegalDocumentVersion(locale, documentKey)).toBe(version);
    }
  );
});

describe("hashLegalDocument", () => {
  test.each(publishedDocuments)(
    "hashes $locale $documentKey to its published version",
    ({ locale, documentKey, version }) => {
      expect(hashLegalDocument(getLegalDocument(locale, documentKey))).toBe(
        version
      );
    }
  );

  test("gives a changed document a new version", () => {
    const document = getLegalDocument("en-US", "marketing-communications");

    expect(
      hashLegalDocument({ ...document, updatedAt: `${document.updatedAt}.` })
    ).not.toBe(getLegalDocumentVersion("en-US", "marketing-communications"));
  });
});
