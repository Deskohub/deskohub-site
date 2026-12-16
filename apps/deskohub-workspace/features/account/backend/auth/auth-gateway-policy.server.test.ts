import "@/shared/testing/workspace-test-env";

import { afterEach, describe, expect, mock, test } from "bun:test";
import { botScreenedSignInPaths } from "@deskohub/workspace-backend/features/account/auth/bot-screened-sign-in";
import { authGatewayScreeningHeader } from "@deskohub/workspace-rpc";
import { Effect } from "effect";

mock.module("server-only", () => ({}));

let enforced = false;
mock.module("@/shared/backend/bot-protection/bot-protection.runtime", () => ({
  isWorkspaceBotIdEnforcedAtRuntime: () => enforced,
}));

let isBot = false;
mock.module("botid/server", () => ({
  checkBotId: () =>
    Promise.resolve({
      isHuman: !isBot,
      isBot,
      isVerifiedBot: false,
      bypassed: false,
    }),
}));

mock.module("@/shared/backend/agent-traffic/agent-traffic-events", () => ({
  scheduleAgentTrafficEvent: () => Effect.void,
}));

const { authGatewayPolicy } = await import("./auth-gateway-policy.server");

/** The screening decision the gateway forwards for a path, if any. */
const screeningFor = async (path: string) => {
  const headers = await Effect.runPromise(
    authGatewayPolicy(path, new Headers())
  );
  return new Map(headers).get(authGatewayScreeningHeader);
};

afterEach(() => {
  enforced = false;
  isBot = false;
});

describe("authGatewayPolicy", () => {
  test("screens Google sign-in with the other BotID-screened sign-ins", async () => {
    expect(botScreenedSignInPaths).toContain("/sign-in/social");
    const screened = botScreenedSignInPaths.filter(
      // The sign-in email also reads its release gate, covered elsewhere.
      (path) => path !== "/sign-in/magic-link"
    );

    for (const path of screened) {
      expect(await screeningFor(`/api/auth${path}`)).toBe("unenforced");
    }
    enforced = true;
    for (const path of screened) {
      expect(await screeningFor(`/api/auth${path}`)).toBe("pass");
    }
    isBot = true;
    for (const path of screened) {
      expect(await screeningFor(`/api/auth${path}`)).toBe("block");
    }
  });

  test("leaves the Google callback and status unscreened", async () => {
    enforced = true;
    isBot = true;

    for (const path of [
      "/api/auth/callback/google",
      "/api/auth/google/status",
    ]) {
      expect(await screeningFor(path)).toBeUndefined();
    }
  });
});
