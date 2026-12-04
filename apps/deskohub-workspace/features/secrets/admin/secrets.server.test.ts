import "@/shared/testing/workspace-test-env";

import { afterEach, describe, expect, mock, test } from "bun:test";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";

const access = mockAdministratorAccess("secrets-page");

const readDeploymentSecrets = mock(() => ({
  CONFIGURED: "s3cr3t",
  BLANK: "  ",
  MISSING: undefined,
}));
const workspaceEnv = await import("@/env");
mock.module("@/env", () => ({ ...workspaceEnv, readDeploymentSecrets }));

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
  readDeploymentSecrets.mockClear();
});

describe("loadSecrets", () => {
  test("lists configured values and marks unset and empty secrets", async () => {
    expect(await loadSecrets()).toEqual([
      { name: "CONFIGURED", state: "set", value: "s3cr3t" },
      { name: "BLANK", state: "empty" },
      { name: "MISSING", state: "unset" },
    ]);
  });

  test.each(["signed-out", "not-administrator", "unavailable"] as const)(
    "never reads the secrets for a %s request",
    async (state) => {
      access.set(state);

      await expect(loadSecrets()).rejects.toBeDefined();
      expect(readDeploymentSecrets).not.toHaveBeenCalled();
    }
  );
});
