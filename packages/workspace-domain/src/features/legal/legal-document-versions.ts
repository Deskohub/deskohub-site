import type { SupportedLocale } from "@deskohub/i18n/locale-registry";

// Backend services record the version of the legal document a customer
// accepted without loading the document text or its rendering, so this module
// holds the versions as plain strings. A Workspace test fails with the current
// versions whenever a document changes in any locale.

/** Every published legal document, by its page path segment. */
export const legalDocumentKeys = [
  "privacy-policy",
  "marketing-communications",
  "terms-and-conditions",
  "cookie-policy",
  "operating-rules",
] as const;

export type LegalDocumentKey = (typeof legalDocumentKeys)[number];

/** The digest a legal document version is computed with. */
export const legalDocumentHashAlgorithm = "sha256";

/** The legal documents the unlimited pass renewal agreement amends. */
export const unlimitedAutoRenewalDocumentKeys = [
  "privacy-policy",
  "terms-and-conditions",
  "operating-rules",
] as const satisfies readonly LegalDocumentKey[];

export type UnlimitedAutoRenewalDocumentKey =
  (typeof unlimitedAutoRenewalDocumentKeys)[number];

/** Locales in which checkout can show the complete renewal terms. */
export type UnlimitedAutoRenewalLocale = "cs-CZ" | "en-US";

/** The version of every published legal document in every locale. */
export const publishedLegalDocumentVersions: Readonly<
  Record<SupportedLocale, Readonly<Record<LegalDocumentKey, string>>>
> = {
  "en-US": {
    "privacy-policy":
      "7ca3873ddc2c9bd6977fb9aa3968098fffc64557c728b653b2ff029068bf4d92",
    "marketing-communications":
      "3aa139f0b2a187e4d7bd7e488174b03c8e43b4a893d221b8527ed8e58db31653",
    "terms-and-conditions":
      "67c5d2be034d9b9f47799c8437ec7d1f9cf482b031b73fc7b6fb68d04502b415",
    "cookie-policy":
      "2f705c21210f6fc44919ba388ddf4456abad86fa88dee41a25d87df7c0f42033",
    "operating-rules":
      "5f86f935f8d3f4d9bce7c5dc5fc966cf162a6da942a1ffcb0aeba5180d861cbf",
  },
  "cs-CZ": {
    "privacy-policy":
      "fbe427f73353085e6a227fae7031c61be1c99de52ecfe2a31dd0ec22d1fbddb8",
    "marketing-communications":
      "3bbaa65156c221b8bf97b74a93c11830fb4f73cbbcd5d144932c51d6b71b4cb7",
    "terms-and-conditions":
      "6e8cee170e6b8a2dda94ecba03f1673e16faba541d8b5130e5948f39bf638458",
    "cookie-policy":
      "8aa600ff58b9d8d896dbe63f55b98774211ea53d031e8021815916b9b11957b6",
    "operating-rules":
      "020f57fb4244db86034bb0b56e583e5c618e885c4412ac1dbf6a8e3d31c6c199",
  },
  "de-DE": {
    "privacy-policy":
      "210b477d135610028fc1684644d53adc27cbaf96613f6ecf1e47a5f4d826a204",
    "marketing-communications":
      "7682c568e3afca420f22c7476bfe1d14eab76fdd668e40f39ef1906c02a1bc77",
    "terms-and-conditions":
      "6e031ee4e7375606f06ffc14aa1c7cb74cfdd6a4289420e532a802af8eec9566",
    "cookie-policy":
      "c1754e2cda352680810ee0826c73ad6149b37b3d9ce2d89b1c9f7ebef49b3934",
    "operating-rules":
      "48906c68b945ca70b60185a736546ce136e6f5d28a297d55925bf320252d41ab",
  },
  "uk-UA": {
    "privacy-policy":
      "5b1da49fd89873cf665b7edf27a637b5280f118af6f6098ffca7591289259ca6",
    "marketing-communications":
      "449dd97773156e2bcea5862a555c36aa61a1dd28965cf0c6ab567a148e8d82d4",
    "terms-and-conditions":
      "0496c9742c18d2bcb7817bef3efb0e82811b7bd8b161193f0a8d88a46ea792d9",
    "cookie-policy":
      "46d2f95acd2e8de5cd0a4fc0bb62aea6ac9475357228f44d9b071194ced0ed5b",
    "operating-rules":
      "a7ad893c2a343f3cc8aeb5b6b995559ea8455066605354f6547fc544282a0c74",
  },
  "sk-SK": {
    "privacy-policy":
      "f464b6cbc710bdd8836f2e24a2ff06e7a06d79b08b18b86610db9a7c3654f610",
    "marketing-communications":
      "ec36404d497d59aa8eb93b6ae808ac7106098459aadee5450e8c92153696c1aa",
    "terms-and-conditions":
      "a617bb5a8f847342ff57c8d1b2ab28e125600faf9be98541e461623a51c20112",
    "cookie-policy":
      "39dd69f612391cf5f4a62a11de40e45270ce12dd3c59ab98e5811533bd3b561b",
    "operating-rules":
      "aca4257908aa40ca6aa5c5eed35458a1e157c8ac0197f1b637fd5013e70224da",
  },
  "vi-VN": {
    "privacy-policy":
      "431ae005187d8f28439b3d0d61d994b20b599e91ad1634c92fa6833c673e9bb2",
    "marketing-communications":
      "7a48ca1500301f44bc87fc89fa88b159386cc8e70ec04bf2374c9ea37c2adf44",
    "terms-and-conditions":
      "a439a51acda7f540626ec60adbee4e16451952c56ab448fdc07753e97d61e835",
    "cookie-policy":
      "45b40480e12b3e026438562a8263bfb64f5804a257c669e65ce9c85c59deef9e",
    "operating-rules":
      "8bcdf0f34c29b578bf67e5e7485298a0b702e192be3667436709806dd9eddbe1",
  },
  "hi-IN": {
    "privacy-policy":
      "890971196d692443d93fa70acd612bdf695a3a1d19960a795426865b2e2f8526",
    "marketing-communications":
      "358888b8c2d137d0ecc28ff406e2267ec833f12f641e18c9380d9620f3ca0882",
    "terms-and-conditions":
      "80d33524a5280aca831e8aa7d9e8d637682734c2656bc0439f1cc9c955a75cf1",
    "cookie-policy":
      "1a1525e0af085f8817a19e2108f592ae8213e6427676c1947a5c3002c9f0b9bb",
    "operating-rules":
      "7ac3b5ee911b9eeee34852fe739badce422bee7e9624a14737ee5d44f99ad483",
  },
};

/** The version of each document the renewal preview serves instead. */
export const unlimitedAutoRenewalPreviewDocumentVersions: Readonly<
  Record<
    UnlimitedAutoRenewalLocale,
    Readonly<Record<UnlimitedAutoRenewalDocumentKey, string>>
  >
> = {
  "cs-CZ": {
    "privacy-policy":
      "7a3ba18058e46e33350af3000be7007caef607ea46c9dfc6a7558cf1a062aef4",
    "terms-and-conditions":
      "1c6def149fa8dac816a8686bb7c1e97aefceb52a0c2693324c981b0420492835",
    "operating-rules":
      "d9a34af2ed75b6f2ce52c4bebb2c5cd492c3d8ed9af137417e54889163444a8b",
  },
  "en-US": {
    "privacy-policy":
      "b970ded9fd6fc58395ea70e8dae057cfc664736229cb8e50617be71e95b8bcfc",
    "terms-and-conditions":
      "3aa4abf3d47a040de91d904f95c9cc288a71b05908733c33657a34083fd2e921",
    "operating-rules":
      "64ec8e397fb5acdc1c1ed17f89aeed3975cb9f33e71f1143ecd5e3dfa88b7340",
  },
};
