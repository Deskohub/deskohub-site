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
      "a92b11c406d051d68cb2dc5e0105a2e455bc77c014df80d65ea453a58fab8450",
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
      "d70c35eefba833fcc387e33e2462cda75a685129144297b7abb6ae4de8079877",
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
      "4ebecd89bc9f0ee1d15713e4473a0237955775a276d249c956be1398522e21de",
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
      "36b61532cbea8ee0a6eed14577a0e02454cc415f9e800c987bd4124e150f7046",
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
      "ebd279e1f6947726ee0391b76e3c3fd6bfd321c1c45aef463f94a7bee46115dd",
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
      "0079055244a85e4e879610577e2acda37e438edc5803196a7be8588ae89cc246",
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
      "2f1bbdceee2ab339eaabd0eae446408eb55a3338f8acd364a9b6fca80f100dac",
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
      "9cf5cdf78570113d24928443fecab31fd71ea4838ee83a8ee769d5ba2d4cae10",
    "operating-rules":
      "b5c86a8842dc2b7fb63873f1b6258a2a7e7e6208ebc4dd3d92fe4d6a7dc9a198",
  },
  "en-US": {
    "privacy-policy":
      "b970ded9fd6fc58395ea70e8dae057cfc664736229cb8e50617be71e95b8bcfc",
    "terms-and-conditions":
      "48d45778ee0a6d89376968869e492e9bc1db4aee0e4fa40eef06b3eec8bc3474",
    "operating-rules":
      "363440e145b8a588c6640055e0c53f65efaee61527361b85ebfa6134974c7ed0",
  },
};
