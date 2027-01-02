import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  type SupportedLocale,
  supportedLocales,
} from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { resendSimulatorAddress } from "@deskohub/test-email";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { makeRecordingWorkspaceDatabase } from "../../../db/recording-database.test-utils";
import type { MagicLinkSendFunction } from "./auth-server";
import { containerSendMagicLink } from "./container-magic-link";
import type { RunAuthEffect } from "./run-auth-effect";

const decodeResendMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      html: Schema.String,
      subject: Schema.String,
      text: Schema.String,
    })
  )
);

// A simulator recipient takes the same Resend route a customer does.
const email = resendSimulatorAddress("delivered", "ada");
const url =
  "https://workspace.example/api/auth/magic-link/verify?token=synthetic-token&callbackURL=%2Faccount";

const runEffect: RunAuthEffect = () => (effect) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ EMAIL_API_KEY: "synthetic-key" })
      )
    )
  );

const requests: string[] = [];
let network: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

beforeEach(() => {
  requests.length = 0;
  network = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (...args: Parameters<typeof fetch>) => {
        requests.push(await new Request(...args).text());
        return Response.json({ id: "synthetic-email" });
      },
      { preconnect: () => undefined }
    )
  );
});
afterEach(() => {
  network.mockRestore();
});

/** Sends as the container does and returns the message Resend receives. */
const sentEmail = async (
  savedLocale: SupportedLocale | undefined,
  data: Pick<Parameters<MagicLinkSendFunction>[0], "code" | "metadata">
) => {
  const recording = await makeRecordingWorkspaceDatabase();
  // The recipient's row: a verified email and the saved language.
  recording.setRows([savedLocale ? [[true, savedLocale]] : []]);
  await containerSendMagicLink(
    Layer.succeed(WorkspaceDatabase, WorkspaceDatabase.make(recording.db)),
    runEffect,
    "production"
  )({ email, url, token: "synthetic-token", ...data });
  expect(requests).toHaveLength(1);
  return decodeResendMessage(requests[0]);
};

const elementText = async (html: string, selector: string) => {
  let content = "";
  await new HTMLRewriter()
    .on(selector, {
      text: (chunk) => {
        content += chunk.text;
      },
    })
    .transform(new Response(html))
    .text();
  return content;
};

describe("container sign-in email", () => {
  test.each(supportedLocales)(
    "sends the branded email in a customer's saved %s",
    async (locale) => {
      const sent = await sentEmail(locale, { code: "482913" });

      expect(sent.subject).toBe(m.accountMagicLinkEmailSubject({}, { locale }));
      expect(sent.html).toContain(`lang="${locale}"`);
      expect(sent.html).toContain("/email/header-die-mark.png");
      expect(
        await elementText(sent.html, 'div[data-skip-in-text="true"]')
      ).toStartWith(m.accountMagicLinkEmailHeading({}, { locale }));
      expect(
        await elementText(
          sent.html,
          `a[href="${url.replaceAll("&", "&amp;")}"][style*="background-color"]`
        )
      ).toContain(m.accountMagicLinkEmailButton({}, { locale }));
      expect(sent.html).toMatch(/<span[^>]*>482<\/span><span[^>]*>913<\/span>/);
      expect(sent.text.match(/^[ \t]*\d{6}[ \t]*$/gm)).toEqual(["482913"]);
      expect(sent.text).toContain(url);
    }
  );

  test("uses the page language for a recipient without an account", async () => {
    const sent = await sentEmail(undefined, {
      code: "482913",
      metadata: { locale: "cs-CZ" },
    });

    expect(sent.html).toContain('lang="cs-CZ"');
  });

  test("sends the branded link alone while sign-in codes are off", async () => {
    const sent = await sentEmail("en-US", {});

    expect(sent.html).toContain("/email/header-die-mark.png");
    expect(sent.text).toContain(url);
    expect(sent.text).not.toMatch(/^\s*\d{6}\s*$/m);
  });
});
