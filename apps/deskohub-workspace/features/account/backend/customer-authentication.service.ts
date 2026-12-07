import type { AuthoritySession } from "@deskohub/workspace-backend/features/account/auth/customer-account-session";
import {
  type AuthoritySessionPhases,
  CustomerAuthentication as Capability,
  readAuthoritySession,
} from "@deskohub/workspace-backend/features/account/backend/customer-authentication.service";
import { env } from "@/env";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";

export {
  type CustomerAccountSession,
  type CustomerAuthenticationEnvironment,
  decodeCustomerAccountSession,
} from "@deskohub/workspace-backend/features/account/backend/customer-authentication.service";

/**
 * The phased authority read as the Promise-shaped session read that
 * `CustomerAuthenticationEnvironment` injects. It rejects with the internal
 * stage failure, which the service recognizes and attributes to its stage.
 * `CustomerAuthentication.Default` composes the phased read directly and
 * never calls this adapter, so the Workspace runner is loaded on demand and
 * the service module stays free of its instrumentation import.
 */
export const makeAuthoritySessionRead =
  (phases: AuthoritySessionPhases) => async (): Promise<AuthoritySession> => {
    const { runWorkspaceEffect } = await import(
      "@/shared/backend/workspace-effect"
    );
    return readAuthoritySession(phases).pipe(
      runWorkspaceEffect("account.authority-session.read")
    );
  };

export class CustomerAuthentication extends Capability {
  static Default = Capability.fromAuthority({
    readBetterAuthSecretsRaw: () => env.BETTER_AUTH_SECRETS,
    phases: {
      requestHeaders: currentRequestHeaders,
      loadAuthority: () => import("@/features/account/server/auth.server"),
    },
  });
}
