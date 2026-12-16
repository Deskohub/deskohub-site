import { PostHogDistinctId } from "@deskohub/analytics-posthog/identifiers";
import type { CustomerAccountId } from "./customer-account";

const accountPrefix = "workspace-account:";

/** This namespace is reserved for identities verified from a customer session. */
export const isPostHogAccountDistinctId = (id: PostHogDistinctId) =>
  id.startsWith(accountPrefix);

/**
 * The PostHog distinct ID of a customer account's person: the one the
 * browser identifies a consented signed-in visitor as, and the one the
 * server links a consenting author's reservation events to.
 */
export const getPostHogAccountDistinctId = (
  accountId: CustomerAccountId
): PostHogDistinctId => PostHogDistinctId.make(`${accountPrefix}${accountId}`);
