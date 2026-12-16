import { describe, expect, test } from "bun:test";
import { EMAIL_TEST_DOMAIN, testEmailAddress } from "@deskohub/test-email";
import { Redacted } from "effect";
import {
  googleConsumerEmailDomains,
  isAuthoritativeGoogleAddress,
  withoutProviderTokens,
} from "./google-sign-in";
import { resolveGoogleSignInConfiguration } from "./google-sign-in-configuration";

const syntheticSecret = `synthetic-google-secret-${crypto.randomUUID()}`;

describe("resolveGoogleSignInConfiguration", () => {
  test.each([
    [undefined, undefined, "disabled"],
    ["  ", "", "disabled"],
    ["synthetic-client-id", syntheticSecret, "enabled"],
    ["synthetic-client-id", undefined, "invalid"],
    ["synthetic-client-id", " ", "invalid"],
    [undefined, syntheticSecret, "invalid"],
  ] as const)(
    "client ID %p with secret %p is %s",
    (clientId, clientSecret, kind) => {
      const configuration = resolveGoogleSignInConfiguration({
        GOOGLE_CLIENT_ID: clientId,
        GOOGLE_CLIENT_SECRET: clientSecret,
      });

      expect(configuration.kind).toBe(kind);
      expect(JSON.stringify(configuration)).not.toContain(syntheticSecret);
    }
  );

  test("keeps the secret redacted and trims both values", () => {
    const configuration = resolveGoogleSignInConfiguration({
      GOOGLE_CLIENT_ID: " synthetic-client-id ",
      GOOGLE_CLIENT_SECRET: ` ${syntheticSecret} `,
    });

    if (configuration.kind !== "enabled") throw new Error("Expected enabled");
    expect(configuration.credentials.clientId).toBe("synthetic-client-id");
    expect(Redacted.value(configuration.credentials.clientSecret)).toBe(
      syntheticSecret
    );
    expect(String(configuration.credentials.clientSecret)).not.toContain(
      syntheticSecret
    );
  });
});

describe("isAuthoritativeGoogleAddress", () => {
  test("trusts Google's own consumer domains without a hosted domain", () => {
    for (const domain of googleConsumerEmailDomains) {
      expect(
        isAuthoritativeGoogleAddress(`synthetic@${domain}`, undefined)
      ).toBe(true);
      expect(
        isAuthoritativeGoogleAddress(
          `Synthetic@${domain.toUpperCase()}`,
          undefined
        )
      ).toBe(true);
    }
  });

  test("trusts a Workspace address only on its own hosted domain", () => {
    const address = testEmailAddress("workspace-member");

    expect(isAuthoritativeGoogleAddress(address, EMAIL_TEST_DOMAIN)).toBe(true);
    expect(
      isAuthoritativeGoogleAddress(address, EMAIL_TEST_DOMAIN.toUpperCase())
    ).toBe(true);
    expect(isAuthoritativeGoogleAddress(address, undefined)).toBe(false);
    expect(
      isAuthoritativeGoogleAddress(address, `sub.${EMAIL_TEST_DOMAIN}`)
    ).toBe(false);
    expect(
      isAuthoritativeGoogleAddress(
        `synthetic@sub.${EMAIL_TEST_DOMAIN}`,
        EMAIL_TEST_DOMAIN
      )
    ).toBe(false);
  });

  test("refuses malformed addresses", () => {
    for (const address of ["", "@", `@${EMAIL_TEST_DOMAIN}`, "synthetic@"]) {
      expect(isAuthoritativeGoogleAddress(address, EMAIL_TEST_DOMAIN)).toBe(
        false
      );
    }
  });
});

describe("withoutProviderTokens", () => {
  const tokens = {
    accessToken: "synthetic-access",
    refreshToken: "synthetic-refresh",
    idToken: "synthetic-id",
    accessTokenExpiresAt: new Date(0),
    refreshTokenExpiresAt: new Date(0),
    scope: "openid email profile",
  };

  test("clears every token field of a new OAuth account", () => {
    expect(
      withoutProviderTokens(
        { providerId: "google", accountId: "synthetic-subject", ...tokens },
        "create"
      )
    ).toEqual({
      providerId: "google",
      accountId: "synthetic-subject",
      accessToken: null,
      refreshToken: null,
      idToken: null,
      accessTokenExpiresAt: null,
      refreshTokenExpiresAt: null,
      scope: null,
    });
  });

  test("clears only the token fields an update writes", () => {
    expect(
      withoutProviderTokens(
        { accessToken: "synthetic-access", updatedAt: new Date(0) },
        "update"
      )
    ).toEqual({ accessToken: null, updatedAt: new Date(0) });
  });

  test("keeps a credential row as written", () => {
    const credential = {
      providerId: "credential",
      password: "synthetic-hash",
    };

    expect(withoutProviderTokens(credential, "create")).toBe(credential);
  });
});
