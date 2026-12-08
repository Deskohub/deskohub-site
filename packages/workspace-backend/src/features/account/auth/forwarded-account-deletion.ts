import { AsyncLocalStorage } from "node:async_hooks";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";

const deletion = new AsyncLocalStorage<CustomerAccountId[]>();

/**
 * Runs a forwarded Better Auth request and reports the account whose
 * deletion it requested, if any, so the edge can anonymise the account's
 * PostHog person after its response.
 */
export const captureAccountDeletion = async <A>(handle: () => Promise<A>) => {
  const request: CustomerAccountId[] = [];
  const result = await deletion.run(request, handle);
  return { result, accountId: request[0] };
};

/** Reports, to the forwarded request it runs in, an account deletion it requested. */
export const reportAccountDeletion = (accountId: CustomerAccountId) => {
  const request = deletion.getStore();
  if (request) request[0] = accountId;
};
