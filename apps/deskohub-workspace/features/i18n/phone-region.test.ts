import { describe, expect, test } from "bun:test";
import { type Locale, locales } from "@deskohub/i18n/paraglide/runtime";
import { defaultPhoneRegion } from "@deskohub/workspace-domain/features/i18n/phone-region";

// Owner decision D22: each locale reads a national number in its visitors'
// region; English serves the Czech venue's guests, so it reads Czech.
const phoneRegions = {
  "cs-CZ": "CZ",
  "en-US": "CZ",
  "de-DE": "DE",
  "uk-UA": "UA",
  "sk-SK": "SK",
  "vi-VN": "VN",
  "hi-IN": "IN",
} as const satisfies Record<Locale, string>;

describe("defaultPhoneRegion", () => {
  test.each(locales)(
    "reads a national number in the region of %s",
    (locale) => {
      expect(defaultPhoneRegion(locale)).toBe(phoneRegions[locale]);
    }
  );
});
