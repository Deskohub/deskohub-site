import { CustomerAccountAccessError } from "@deskohub/workspace-domain/features/account/customer-account";
import { Effect } from "effect";
import type { CustomerAccountSession } from "../auth/customer-account-session";

/**
 * The session's identity when it is signed in and its account isn't awaiting
 * deletion: no session fails `unauthenticated`, a deletion marker
 * `link-required` with `deletion-requested`. `requireActive` is this over the
 * session read; standing fakes in tests reuse it so their `requireActive`
 * refuses exactly as the module does.
 */
export const requireVerifiedIdentity = (
  user: CustomerAccountSession | null
): Effect.Effect<CustomerAccountSession, CustomerAccountAccessError> => {
  if (!user) {
    return Effect.fail(
      new CustomerAccountAccessError({ reason: "unauthenticated" })
    );
  }
  if (user.deletionRequested) {
    return Effect.fail(
      new CustomerAccountAccessError({
        reason: "link-required",
        linkReason: "deletion-requested",
      })
    );
  }
  return Effect.succeed(user);
};
