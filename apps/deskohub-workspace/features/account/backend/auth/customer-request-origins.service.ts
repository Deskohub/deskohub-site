import "server-only";

import { CustomerRequestOrigins } from "@deskohub/workspace-backend/features/account/auth/customer-request-origins.service";

export { CustomerRequestOrigins };

/** Asks the Workspace's Better Auth, loading it only when a request asks. */
export const workspaceCustomerRequestOrigins = CustomerRequestOrigins.fromAuth(
  async () => (await import("@/features/account/server/auth.server")).auth
);
