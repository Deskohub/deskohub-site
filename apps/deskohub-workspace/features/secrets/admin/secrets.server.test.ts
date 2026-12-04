import "@/shared/testing/workspace-test-env";

import { afterEach, describe, expect, mock, test } from "bun:test";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";

const access = mockAdministratorAccess("secrets-page");

const workspaceEnv = await import("@/env");
const overrides = {
  NEXI_API_KEY: "s3cr3t",
  EMAIL_API_KEY: "  ",
  POSTHOG_API_KEY: undefined,
  REVIEW_ACCOUNT_CREDENTIALS: [{ email: "review@example.test" }],
} satisfies Partial<typeof workspaceEnv.env>;
const secretReads: string[] = [];
// Records each secret the loader reads, so the gate tests can prove none is.
const env = { ...workspaceEnv.env };
for (const [name, value] of Object.entries(overrides)) {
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

afterEach(() => {
  access.reset();
  secretReads.length = 0;
});

describe("loadSecrets", () => {
  test("lists configured values and marks unset or blank secrets", async () => {
    const entries = await loadSecrets();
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
      value: '[{"email":"review@example.test"}]',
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
