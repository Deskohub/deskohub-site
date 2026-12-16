import "server-only";

import { botScreenedSignInPaths } from "@deskohub/workspace-backend/features/account/auth/bot-screened-sign-in";
import {
  authGatewayPasskeyGateHeader,
  authGatewayScreeningHeader,
  authGatewaySignInCodeGateHeader,
} from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import {
  PasskeyReleaseGate,
  SignInCodeReleaseGate,
} from "@/features/account/backend/account-release-gates";
import {
  PasskeyReleaseGateForRun,
  SignInCodeReleaseGateForRun,
} from "@/features/account/backend/account-release-gates-run";
import { classifyAgentTraffic } from "@/shared/agent-traffic/agent-traffic";
import { isWorkspaceBotIdEnforcedAtRuntime } from "@/shared/backend/bot-protection/bot-protection.runtime";
import { BotProtectionService } from "@/shared/backend/bot-protection/bot-protection.service";
import { CurrentAgentTraffic } from "@/shared/backend/workspace-request-context";
import { customerAgentNames } from "@/shared/bot-protection/customer-agents";

const screenedPaths = new Set(
  botScreenedSignInPaths.map((path) => `/api/auth${path}`)
);
const passkeyRegistrationPaths = new Set([
  "/api/auth/passkey/generate-register-options",
  "/api/auth/passkey/verify-registration",
]);

const screenSignIn = (headers: Headers) =>
  Effect.suspend(() =>
    isWorkspaceBotIdEnforcedAtRuntime()
      ? BotProtectionService.use((botProtection) =>
          botProtection.verifyHuman({
            verificationFailurePolicy: "deny",
            verifiedBots: { allow: customerAgentNames },
            callSite: "account.sign-in",
          })
        ).pipe(
          Effect.provide(BotProtectionService.Default),
          Effect.provideService(
            CurrentAgentTraffic,
            classifyAgentTraffic(headers)
          ),
          Effect.as("pass" as const),
          Effect.catchTags({
            BotDetectedError: () => Effect.succeed("block" as const),
            BotVerificationError: () =>
              Effect.logWarning(
                "Workspace BotID unavailable during auth gateway screening."
              ).pipe(Effect.as("verification-unavailable" as const)),
          })
        )
      : Effect.succeed("unenforced" as const)
  );

/** Evaluates platform-specific checks at the trusted frontend edge. */
export const authGatewayPolicy = Effect.fnUntraced(function* (
  path: string,
  requestHeaders: Headers
) {
  const headers: Array<readonly [string, string]> = [];
  if (screenedPaths.has(path)) {
    const screening = yield* screenSignIn(requestHeaders);
    headers.push([authGatewayScreeningHeader, screening]);
    if (screening !== "block" && path === "/api/auth/sign-in/magic-link") {
      const enabled = yield* SignInCodeReleaseGate.isOpen.pipe(
        Effect.provide(SignInCodeReleaseGateForRun)
      );
      headers.push([
        authGatewaySignInCodeGateHeader,
        enabled ? "open" : "closed",
      ]);
    }
  }
  if (passkeyRegistrationPaths.has(path)) {
    const enabled = yield* PasskeyReleaseGate.isOpen.pipe(
      Effect.provide(PasskeyReleaseGateForRun)
    );
    headers.push([authGatewayPasskeyGateHeader, enabled ? "open" : "closed"]);
  }
  return headers;
});
