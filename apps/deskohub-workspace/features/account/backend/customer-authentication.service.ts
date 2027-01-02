import { CustomerAuthentication as Capability } from "@deskohub/workspace-backend/features/account/backend/customer-authentication.service";
import { backendEnv } from "@/env";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";

export {
  type CustomerAccountSession,
  type CustomerAuthenticationEnvironment,
  decodeCustomerAccountSession,
} from "@deskohub/workspace-backend/features/account/backend/customer-authentication.service";

export class CustomerAuthentication extends Capability {
  static Default = Capability.fromAuthority({
    readBetterAuthSecretsRaw: () => backendEnv.BETTER_AUTH_SECRETS,
    phases: {
      requestHeaders: currentRequestHeaders,
      loadAuthority: () => import("@/features/account/server/auth.server"),
    },
  });
}
