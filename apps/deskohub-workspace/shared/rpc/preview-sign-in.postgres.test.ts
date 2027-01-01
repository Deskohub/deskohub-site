import { describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import * as backend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { getLegalDocumentVersion } from "@deskohub/workspace-domain/features/legal/legal-document-version";
import { savedConsentCookie } from "@deskohub/workspace-domain/shared/utils/consent-cookie.test-utils";
import { Effect, Option, Schema } from "effect";
import { getAuthCallbackPath } from "@/features/account/routes";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";

const readSignInChoice = Schema.decodeUnknownOption(
  Schema.Struct({ status: Schema.Literal(true), signInCode: Schema.Boolean })
);

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "email sign-in on installed previews",
  () => {
    test("sends sign-in email and records the notice shown by each preview", async () => {
      const decisions: boolean[] = [];
      let ordinary = 0;
      let approve: ((origin: string, app: boolean) => Request) | undefined;
      const mail = await import(
        "@deskohub/workspace-backend/features/account/auth/magic-link-email"
      );
      const render = mail.renderMagicLinkEmail;
      mock.module(
        "@deskohub/workspace-backend/features/account/auth/magic-link-email",
        () => ({
          ...mail,
          renderMagicLinkEmail: (input: Parameters<typeof render>[0]) => {
            decisions.push(input.code !== undefined);
            approve = (origin, app) => {
              const url = new URL(input.url);
              if (
                url.origin !== origin ||
                url.pathname !==
                  (app ? "/app/auth/callback" : "/api/auth/magic-link/verify")
              ) {
                throw new Error("Sign-in link did not target this preview");
              }
              if (app) {
                // App Links carry the sign-in proof to the app. It verifies
                // with the same API without a redirect callback.
                expect([...url.searchParams.keys()]).toEqual(["token"]);
                url.pathname = "/api/auth/magic-link/verify";
              }
              return new Request(url, {
                headers: {
                  cookie: savedConsentCookie({
                    categories: ["necessary", "analytics"],
                    lastConsentTimestamp: "2026-11-02T09:30:00.000Z",
                    languageCode: "en-US",
                  }),
                },
              });
            };
            return render(input);
          },
        })
      );
      const sender = await import("@deskohub/email-resend");
      mock.module("@deskohub/email-resend", () => ({
        ...sender,
        makeResendEmailProvider: () => {
          ordinary++;
          throw new Error("Ordinary email provider reached");
        },
      }));
      await withInstalledCustomers(
        backend,
        async ({ one, two, firstSuite, secondSuite, withFrontend, run }) => {
          for (const [app, suite, enabled] of [
            [one, firstSuite, true],
            [two, secondSuite, false],
          ] as const) {
            await withFrontend(app, ({ routes, origin }) =>
              Effect.promise(async () => {
                // Native hands off to the web sign-in screen. It and the PWA
                // both submit the app callback and the page's chosen locale.
                for (const [surface, callbackURL] of [
                  ["web", getAuthCallbackPath("cs-CZ")],
                  ["app", "/app/auth/callback"],
                ] as const) {
                  const reply = await routes.auth(
                    new Request(
                      new URL("/api/auth/sign-in/magic-link", origin),
                      {
                        method: "POST",
                        headers: { origin, "content-type": "application/json" },
                        body: JSON.stringify({
                          email: testEmailAddress(
                            `preview-login-${surface}-${run}`
                          ),
                          callbackURL,
                          metadata: { locale: "cs-CZ" },
                        }),
                      }
                    )
                  );
                  expect(ordinary).toBe(0);
                  expect(reply.status).toBe(200);
                  const choice = readSignInChoice(await reply.json());
                  expect(
                    Option.map(choice, (answer) => answer.signInCode)
                  ).toEqual(Option.some(enabled));
                  const confirm = approve;
                  if (!confirm) throw new Error("Missing sign-in message");
                  approve = undefined;
                  const appLink = surface === "app";
                  const response = await routes.auth(confirm(origin, appLink));
                  expect(response.status).toBe(appLink ? 200 : 302);
                  expect(response.headers.has("set-cookie")).toBe(true);
                }
                const { rows } = await suite.database.pool.query<{
                  decision: string;
                  locale: string;
                  document_hash: string;
                }>(
                  "select decision,locale,document_hash from account_analytics_consent_decisions where source='sign_in_mirror'"
                );
                expect(rows.length).toBe(2);
                for (const row of rows) {
                  expect(row.decision).toBe("grant");
                  expect(row.locale).toBe("en-US");
                  expect(
                    row.document_hash ===
                      getLegalDocumentVersion("en-US", "privacy-policy", {
                        unlimitedAutoRenewalEnabled: !enabled,
                      })
                  ).toBe(true);
                }
              })
            );
          }
          expect(ordinary).toBe(0);
          expect(decisions).toEqual([true, true, false, false]);
        },
        {
          first: {
            login_email_code: true,
            cowork_unlimited_auto_renewal: false,
          },
          second: {
            login_email_code: false,
            cowork_unlimited_auto_renewal: true,
          },
        }
      );
    }, 120_000);
  }
);
