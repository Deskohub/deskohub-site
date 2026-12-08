import { linkedAccountFailure } from "@deskohub/workspace-backend/features/account/backend/linked-customer-account";
import { Effect } from "effect";
import {
  CustomerAccountAccessError,
  customerAccountUnavailable,
} from "@/features/account/customer-account";
import { CurrentCustomerAccount } from "./current-customer-account";

export {
  linkedAccountFailure,
  requireLinkedCustomerAccount,
} from "@deskohub/workspace-backend/features/account/backend/linked-customer-account";

/**
 * The session's linked customer account from its stored link only: it never
 * claims, reactivates, or asks Dotypos, so a page or action that only a
 * linked account offers can check it cheaply. Any other standing fails as
 * `requireLinkedCustomerAccount` words it, an account without a stored link
 * as `link-required` with `not-found`, and a linked account whose review
 * marker couldn't be read as unavailable.
 */
export const peekLinkedCustomerAccount = Effect.flatMap(
  CurrentCustomerAccount,
  (current) => current.peek
).pipe(
  Effect.flatMap((standing) => {
    switch (standing.kind) {
      case "linked":
        return standing.reviewMarker === "absent"
          ? Effect.succeed(standing.account)
          : Effect.fail(customerAccountUnavailable("account.review"));
      case "unlinked":
        return Effect.fail(
          new CustomerAccountAccessError({
            reason: "link-required",
            linkReason: "not-found",
          })
        );
      default:
        return Effect.fail(linkedAccountFailure(standing));
    }
  }),
  Effect.withSpan("account.peekLinkedCustomerAccount")
);
