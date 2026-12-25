import type { AuthoritySession } from "@deskohub/workspace-backend/features/account/auth/customer-account-session";
import {
  type AuthoritySessionPhases,
  readAuthoritySession,
} from "@deskohub/workspace-backend/features/account/backend/customer-authentication.service";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";

/**
 * The phased authority read as the Promise-shaped session read that
 * `CustomerAuthenticationEnvironment` injects. It rejects with the internal
 * stage failure, which the service recognizes and attributes to its stage.
 */
export const makeAuthoritySessionRead =
  (phases: AuthoritySessionPhases) => (): Promise<AuthoritySession> =>
    readAuthoritySession(phases).pipe(
      runWorkspaceEffect("account.authority-session.read")
    );
