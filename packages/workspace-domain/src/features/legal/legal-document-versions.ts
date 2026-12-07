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
      "0a427e30f84f13fe97e256ec78f448471ca8d535b424288334c8e1fdf7a8dd36",
    "marketing-communications":
      "3aa139f0b2a187e4d7bd7e488174b03c8e43b4a893d221b8527ed8e58db31653",
    "terms-and-conditions":
      "f3f7b3b12313833bbbedad6e1db25bc3a786515e8f991efa1587508093632abc",
    "cookie-policy":
      "2f705c21210f6fc44919ba388ddf4456abad86fa88dee41a25d87df7c0f42033",
    "operating-rules":
      "e69886ff907b73eae138a3675b4ae72f32827fdc335c7dc5133830bc388b3d44",
  },
  "cs-CZ": {
    "privacy-policy":
      "38548d6cf52321767ff4ac88777f113b1e56cf0b97c3181d65da1d83bb430f5d",
    "marketing-communications":
      "3bbaa65156c221b8bf97b74a93c11830fb4f73cbbcd5d144932c51d6b71b4cb7",
    "terms-and-conditions":
      "ef50e0324dc52d500cc180f4ed07ab309bd13d1367fd9efe52a9d9da9bed98a8",
    "cookie-policy":
      "8aa600ff58b9d8d896dbe63f55b98774211ea53d031e8021815916b9b11957b6",
    "operating-rules":
      "3379c38394e22f0a2d5f5e4590a40c8b2ed0ea8b27fe85aa3ae1eadae917293f",
  },
  "de-DE": {
    "privacy-policy":
      "134a4dc621799e95f96c301db8ecf7d6f4382469b0e3cff603af1d7164a298f5",
    "marketing-communications":
      "7682c568e3afca420f22c7476bfe1d14eab76fdd668e40f39ef1906c02a1bc77",
    "terms-and-conditions":
      "02e94bd3ad3e3c520cb6a21a51dd49d68588ca32ea3f21d1ae03419dbc15c19c",
    "cookie-policy":
      "c1754e2cda352680810ee0826c73ad6149b37b3d9ce2d89b1c9f7ebef49b3934",
    "operating-rules":
      "02bc84688758e523db81b9297ce1598fa87529ffcc5f44d6782ead0357c5758e",
  },
  "uk-UA": {
    "privacy-policy":
      "aeb217b4a87dddbd839f73323ee34ad8b8c83676316bc9ef5ca342ebcfaa919e",
    "marketing-communications":
      "449dd97773156e2bcea5862a555c36aa61a1dd28965cf0c6ab567a148e8d82d4",
    "terms-and-conditions":
      "a2632017f2de5c6481ae3b25608ca785727eba77412b1b97922b29ebdb7e071c",
    "cookie-policy":
      "46d2f95acd2e8de5cd0a4fc0bb62aea6ac9475357228f44d9b071194ced0ed5b",
    "operating-rules":
      "b53d9fa3ddd551b8be5d5ebba54495dfcf5626be00c8958a96750c4365da90c1",
  },
  "sk-SK": {
    "privacy-policy":
      "ae3b77e77ee513f2c2df9ef38241b57483a960e430de645d8113728e41bcdf3d",
    "marketing-communications":
      "ec36404d497d59aa8eb93b6ae808ac7106098459aadee5450e8c92153696c1aa",
    "terms-and-conditions":
      "e0006958ad05be405663659b7e50e88c35704ca7f24d2030c7a009bda051512e",
    "cookie-policy":
      "39dd69f612391cf5f4a62a11de40e45270ce12dd3c59ab98e5811533bd3b561b",
    "operating-rules":
      "3eaaa770c5d42b57af4733e4c7de040c848821f7bff680110e1fef9a5c86f743",
  },
  "vi-VN": {
    "privacy-policy":
      "c37d3c040c6b052dea8166675c31626fc39be600d7125aaf0aef4ebf8152386c",
    "marketing-communications":
      "7a48ca1500301f44bc87fc89fa88b159386cc8e70ec04bf2374c9ea37c2adf44",
    "terms-and-conditions":
      "ebe0e91beb5b9e71332caeb6a854ce4ca3f0144c5a7322de522019658a9e0fb1",
    "cookie-policy":
      "45b40480e12b3e026438562a8263bfb64f5804a257c669e65ce9c85c59deef9e",
    "operating-rules":
      "7453ce68f1ff7631f8b701198a0ede5dd0d44485a9afef2cc1d3d9fb94ec52ca",
  },
  "hi-IN": {
    "privacy-policy":
      "24d0a4e52730f78168b7f7a38cc9f3d9d6680b42dd5bf05fb9451764de0be978",
    "marketing-communications":
      "358888b8c2d137d0ecc28ff406e2267ec833f12f641e18c9380d9620f3ca0882",
    "terms-and-conditions":
      "adfb44833fb93bc3d58e24dc1df6a0e1b0c146485b41c32d8adbdd35a58473bd",
    "cookie-policy":
      "1a1525e0af085f8817a19e2108f592ae8213e6427676c1947a5c3002c9f0b9bb",
    "operating-rules":
      "1d14d4f5332eedc25962fb213b891a4ef45012b3aaa3d5b77d4312786f5904a3",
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
      "160959658345a77286986736cbc470c560922037cff9b6517a5c5c5e7c6e8422",
    "terms-and-conditions":
      "94d271c67f89f11aa5fc5f242341f6ab98cef59ecc3d24c5caeffeb4101cb5b5",
    "operating-rules":
      "817cf8bc7250410853bec1f524db5da30b1a3974f82f399f9b50e48b1bad52d1",
  },
  "en-US": {
    "privacy-policy":
      "aa0a204782e923356722cf47a8107b2669956efff1a7dd37a9e614db1855909e",
    "terms-and-conditions":
      "01344f71f5ae2aa43259a6fbcce62696ff2f747c89c7c0ac861fae3c74a00a63",
    "operating-rules":
      "4e474716f66598fce3ffdca5416d7bfc152cfd7533eee5a7a0d446da505d2d00",
  },
};
