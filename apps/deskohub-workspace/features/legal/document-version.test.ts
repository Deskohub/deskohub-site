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
    version: "67c5d2be034d9b9f47799c8437ec7d1f9cf482b031b73fc7b6fb68d04502b415",
  },
  {
    locale: "en-US",
    documentKey: "operating-rules",
    version: "5f86f935f8d3f4d9bce7c5dc5fc966cf162a6da942a1ffcb0aeba5180d861cbf",
  },
  {
    locale: "en-US",
    documentKey: "privacy-policy",
    version: "0a427e30f84f13fe97e256ec78f448471ca8d535b424288334c8e1fdf7a8dd36",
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
    version: "6e8cee170e6b8a2dda94ecba03f1673e16faba541d8b5130e5948f39bf638458",
  },
  {
    locale: "cs-CZ",
    documentKey: "operating-rules",
    version: "020f57fb4244db86034bb0b56e583e5c618e885c4412ac1dbf6a8e3d31c6c199",
  },
  {
    locale: "cs-CZ",
    documentKey: "privacy-policy",
    version: "38548d6cf52321767ff4ac88777f113b1e56cf0b97c3181d65da1d83bb430f5d",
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
    version: "6e031ee4e7375606f06ffc14aa1c7cb74cfdd6a4289420e532a802af8eec9566",
  },
  {
    locale: "de-DE",
    documentKey: "operating-rules",
    version: "48906c68b945ca70b60185a736546ce136e6f5d28a297d55925bf320252d41ab",
  },
  {
    locale: "de-DE",
    documentKey: "privacy-policy",
    version: "134a4dc621799e95f96c301db8ecf7d6f4382469b0e3cff603af1d7164a298f5",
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
    version: "0496c9742c18d2bcb7817bef3efb0e82811b7bd8b161193f0a8d88a46ea792d9",
  },
  {
    locale: "uk-UA",
    documentKey: "operating-rules",
    version: "a7ad893c2a343f3cc8aeb5b6b995559ea8455066605354f6547fc544282a0c74",
  },
  {
    locale: "uk-UA",
    documentKey: "privacy-policy",
    version: "aeb217b4a87dddbd839f73323ee34ad8b8c83676316bc9ef5ca342ebcfaa919e",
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
    version: "a617bb5a8f847342ff57c8d1b2ab28e125600faf9be98541e461623a51c20112",
  },
  {
    locale: "sk-SK",
    documentKey: "operating-rules",
    version: "aca4257908aa40ca6aa5c5eed35458a1e157c8ac0197f1b637fd5013e70224da",
  },
  {
    locale: "sk-SK",
    documentKey: "privacy-policy",
    version: "ae3b77e77ee513f2c2df9ef38241b57483a960e430de645d8113728e41bcdf3d",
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
    version: "a439a51acda7f540626ec60adbee4e16451952c56ab448fdc07753e97d61e835",
  },
  {
    locale: "vi-VN",
    documentKey: "operating-rules",
    version: "8bcdf0f34c29b578bf67e5e7485298a0b702e192be3667436709806dd9eddbe1",
  },
  {
    locale: "vi-VN",
    documentKey: "privacy-policy",
    version: "c37d3c040c6b052dea8166675c31626fc39be600d7125aaf0aef4ebf8152386c",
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
    version: "80d33524a5280aca831e8aa7d9e8d637682734c2656bc0439f1cc9c955a75cf1",
  },
  {
    locale: "hi-IN",
    documentKey: "operating-rules",
    version: "7ac3b5ee911b9eeee34852fe739badce422bee7e9624a14737ee5d44f99ad483",
  },
  {
    locale: "hi-IN",
    documentKey: "privacy-policy",
    version: "24d0a4e52730f78168b7f7a38cc9f3d9d6680b42dd5bf05fb9451764de0be978",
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
