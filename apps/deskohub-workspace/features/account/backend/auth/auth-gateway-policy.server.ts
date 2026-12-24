import "server-only";

import { authGatewayScreeningHeader } from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { classifyAgentTraffic } from "@/shared/agent-traffic/agent-traffic";
import { isWorkspaceBotIdEnforcedAtRuntime } from "@/shared/backend/bot-protection/bot-protection.runtime";
import { BotProtectionService } from "@/shared/backend/bot-protection/bot-protection.service";
import { CurrentAgentTraffic } from "@/shared/backend/workspace-request-context";
import { customerAgentNames } from "@/shared/bot-protection/customer-agents";
import { botScreenedSignInPaths } from "@/shared/bot-protection/protected-routes";

const screenedPaths = new Set(
  botScreenedSignInPaths.map((path) => `/api/auth${path}`)
);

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

/** Screens sign-in at the trusted frontend edge, where BotID runs. */
export const authGatewayPolicy = Effect.fnUntraced(function* (
  path: string,
  requestHeaders: Headers
) {
  if (!screenedPaths.has(path)) return [];
  const screening = yield* screenSignIn(requestHeaders);
  return [[authGatewayScreeningHeader, screening] as const];
});
