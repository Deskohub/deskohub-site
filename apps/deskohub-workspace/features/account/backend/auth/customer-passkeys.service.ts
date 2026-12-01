import { CustomerPasskeys as Capability } from "@deskohub/workspace-backend/features/account/backend/auth/customer-passkeys.service";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";

export class CustomerPasskeys extends Capability {
  /** The passkeys Better Auth lists for the current request's session. */
  static Default = Capability.fromListing({
    requestHeaders: currentRequestHeaders,
    listPasskeys: async (headers) => {
      const { auth } = await import("@/features/account/server/auth.server");
      return auth.api.listPasskeys({ headers });
    },
  });
}
