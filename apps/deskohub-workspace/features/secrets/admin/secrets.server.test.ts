import "@/shared/testing/workspace-test-env";

import { afterEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";

const access = mockAdministratorAccess("secrets-page");

const workspaceEnv = await import("@/env");
const envSecretNames = [
  "DATABASE_URL",
  "DATABASE_URL_UNPOOLED",
  "BETTER_AUTH_SECRETS",
  "REVIEW_ACCOUNT_CREDENTIALS",
  "GOOGLE_CLIENT_SECRET",
  "CHECKOUT_PAY_STATE_KEYS",
  "CHECKOUT_RETURN_STATE_TOKEN_SECRET",
  "RESERVATION_ACCESS_TOKEN_SECRET",
  "NEXI_API_KEY",
  "FIO_RECEIVING_ACCOUNTS",
  "DOTYPOS_CLIENT_SECRET",
  "DOTYPOS_REFRESH_TOKEN",
  "DOTYPOS_RESERVATION_WEBHOOK_SECRET",
  "IGLOOHOME_CLIENT_SECRET",
  "GOOGLE_CALENDAR_PRIVATE_KEY",
  "EMAIL_API_KEY",
  "RESEND_WEBHOOK_SECRET",
  "POSTHOG_API_KEY",
  "POSTHOG_PERSON_PRIVACY_API_KEY",
  "POSTHOG_EMAIL_SECRET_KEY",
  "POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET",
  "ANALYTICS_WAREHOUSE_SOURCE_TOKEN",
  "CLOUDINARY_API_KEY",
  "CLOUDINARY_API_SECRET",
  "MOBILE_UPDATES_PUBLISH_TOKEN",
  "MOBILE_UPDATES_SIGNING_PRIVATE_KEY",
  "CRON_SECRET",
  "VERCEL_AUTOMATION_BYPASS_SECRET",
] as const;
// Taken before mocking `@/env`: its namespace is live, so a later read would
// reach the mock.
const { readAccountingDocumentSnapshotSecrets } = workspaceEnv;
const snapshotSecretNames = Object.keys(
  readAccountingDocumentSnapshotSecrets()
);
const displayedSecretNames = [
  ...envSecretNames.slice(0, envSecretNames.indexOf("NEXI_API_KEY")),
  ...snapshotSecretNames,
  ...envSecretNames.slice(envSecretNames.indexOf("NEXI_API_KEY")),
];
const reviewCredential = {
  email: testEmailAddress("secrets-review-account"),
  password: "synthetic-review-password",
};
const overrides: Partial<typeof workspaceEnv.env> = {
  NEXI_API_KEY: "s3cr3t",
  EMAIL_API_KEY: "  ",
  POSTHOG_API_KEY: undefined,
  DOTYPOS_RESERVATION_WEBHOOK_SECRET: "synthetic-webhook-secret",
  REVIEW_ACCOUNT_CREDENTIALS: [reviewCredential],
};
const secretReads: string[] = [];
// Records each secret the loader reads, so the gate tests can prove none is.
const env = { ...workspaceEnv.env };
for (const name of envSecretNames) {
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
mock.module("@/env", () => ({
  ...workspaceEnv,
  env,
  readAccountingDocumentSnapshotSecrets: () => {
    secretReads.push(...snapshotSecretNames);
    return readAccountingDocumentSnapshotSecrets();
  },
}));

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

    expect(snapshotSecretNames).not.toHaveLength(0);
    expect(entries.map((entry) => entry.name)).toEqual(displayedSecretNames);
    const byName = new Map(entries.map((entry) => [entry.name, entry]));

    expect(byName.get("NEXI_API_KEY")).toEqual({
      name: "NEXI_API_KEY",
      state: "set",
      value: "s3cr3t",
    });
    expect(byName.get("DOTYPOS_RESERVATION_WEBHOOK_SECRET")).toEqual({
      name: "DOTYPOS_RESERVATION_WEBHOOK_SECRET",
      state: "set",
      value: "synthetic-webhook-secret",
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
