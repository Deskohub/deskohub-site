import "@/shared/testing/workspace-test-env";

import { afterEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";

const access = mockAdministratorAccess("secrets-page");

const workspaceEnv = await import("@/env");
const secretNames = [
  "BETTER_AUTH_SECRETS",
  "CHECKOUT_PAY_STATE_KEYS",
  "REVIEW_ACCOUNT_CREDENTIALS",
  "NEXI_API_KEY",
  "FIO_RECEIVING_ACCOUNTS",
  "GOOGLE_CALENDAR_PRIVATE_KEY",
  "EMAIL_API_KEY",
  "RESEND_WEBHOOK_SECRET",
  "POSTHOG_API_KEY",
  "POSTHOG_EMAIL_SECRET_KEY",
  "POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET",
  "CLOUDINARY_API_SECRET",
] as const;
const reviewCredential = {
  email: testEmailAddress("secrets-review-account"),
  password: "synthetic-review-password",
};
const overrides: Partial<typeof workspaceEnv.env> = {
  NEXI_API_KEY: "s3cr3t",
  EMAIL_API_KEY: "  ",
  POSTHOG_API_KEY: undefined,
  REVIEW_ACCOUNT_CREDENTIALS: [reviewCredential],
};
const secretReads: string[] = [];
// Records each secret the loader reads, so the gate tests can prove none is.
const env = { ...workspaceEnv.env };
for (const name of secretNames) {
  const value = Object.hasOwn(overrides, name)
    ? overrides[name]
    : workspaceEnv.env[name];
  Object.defineProperty(env, name, {
    get: () => {
      secretReads.push(name);
      return value;
    },
  });
}
mock.module("@/env", () => ({ ...workspaceEnv, env }));

const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
  headers: async () => new Headers(),
}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: () => undefined,
  connection: () => Promise.resolve(),
}));
mock.module("next/root-params", () => ({ locale: async () => "en-US" }));

const { loadSecrets } = await import("./secrets.server");

test("importing the loader reads no secret", () => {
  expect(secretReads).toEqual([]);
});

afterEach(() => {
  access.reset();
  secretReads.length = 0;
});

describe("loadSecrets", () => {
  test("lists configured values and marks unset or blank secrets", async () => {
    const entries = await loadSecrets();

    expect(entries.map((entry) => entry.name)).toEqual([...secretNames]);
    const byName = new Map(entries.map((entry) => [entry.name, entry]));

    expect(byName.get("NEXI_API_KEY")).toEqual({
      name: "NEXI_API_KEY",
      state: "set",
      value: "s3cr3t",
    });
    expect(byName.get("EMAIL_API_KEY")?.state).toBe("unset");
    expect(byName.get("POSTHOG_API_KEY")?.state).toBe("unset");
    expect(byName.get("REVIEW_ACCOUNT_CREDENTIALS")).toEqual({
      name: "REVIEW_ACCOUNT_CREDENTIALS",
      state: "set",
      value: JSON.stringify([reviewCredential]),
    });
  });

  test.each(["signed-out", "not-administrator", "unavailable"] as const)(
    "never reads the secrets for a %s request",
    async (state) => {
      access.set(state);

      await expect(loadSecrets()).rejects.toBeDefined();
      expect(secretReads).toEqual([]);
    }
  );
});
