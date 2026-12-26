import { describe, expect, test } from "bun:test";
import * as m from "@deskohub/i18n/paraglide/messages";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect } from "effect";
import { renderMagicLinkEmail } from "./magic-link-email";

const customerEmail = testEmailAddress("ada");
const signInUrl =
  "https://workspace.example/api/auth/magic-link/verify?token=preview-token";

const requestFor = (locale: "en-US" | "cs-CZ") => ({
  email: customerEmail,
  url: signInUrl,
  locale,
});

describe("Magic-link email renderer", () => {
  test("embeds the bearer URL only in the rendered body", async () => {
    const rendered = await Effect.runPromise(
      renderMagicLinkEmail(requestFor("en-US"))
    );

    expect(rendered.html).toContain(signInUrl);
    expect(rendered.text).toContain(signInUrl);
    expect(rendered.subject).not.toContain("token=");
    expect(rendered.subject).not.toContain(customerEmail);
  });

  test.each(["en-US", "cs-CZ"] as const)(
    "puts the %s sign-in code alone on exactly one bare text line",
    async (locale) => {
      const rendered = await Effect.runPromise(
        renderMagicLinkEmail({ ...requestFor(locale), code: "482913" })
      );

      expect(rendered.text.match(/^[ \t]*\d{6}[ \t]*$/gm)).toEqual(["482913"]);
      expect(rendered.text).toContain(
        m.accountMagicLinkEmailCodeIntro({}, { locale })
      );
      expect(rendered.text).toContain(
        m.accountMagicLinkEmailCodeExpiry({}, { locale })
      );
      expect(rendered.html).toMatch(
        /<span[^>]*>482<\/span><span[^>]*>913<\/span>/
      );
      expect(rendered.subject).not.toContain("482913");
    }
  );

  test.each(["en-US", "cs-CZ"] as const)(
    "omits the code and its instructions for %s when there is no code",
    async (locale) => {
      const rendered = await Effect.runPromise(
        renderMagicLinkEmail(requestFor(locale))
      );

      for (const body of [rendered.text, rendered.html]) {
        expect(body).not.toContain(
          m.accountMagicLinkEmailCodeIntro({}, { locale })
        );
        expect(body).not.toContain(
          m.accountMagicLinkEmailCodeExpiry({}, { locale })
        );
      }
      expect(rendered.text).not.toMatch(/^\s*\d{6}\s*$/m);
    }
  );
});
