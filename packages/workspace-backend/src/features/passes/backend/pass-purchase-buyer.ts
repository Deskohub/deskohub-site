import type { PassPurchaseBuyer } from "@deskohub/workspace-domain/features/passes/pass-purchase-details";
import { Effect } from "effect";
import { logStandingOutage } from "../../account/backend/account-outage";
import { CurrentCustomerAccount } from "../../account/backend/current-customer-account";
import { CustomerAccountContactService } from "../../account/backend/customer-account-contact.service";

export const readPassPurchaseBuyer = Effect.fn("readPassPurchaseBuyer")(
  function* () {
    const account = yield* CurrentCustomerAccount;
    const standing = yield* account.peek;
    switch (standing.kind) {
      case "signed-out":
      case "unverified":
        return { kind: "signed-out" } satisfies PassPurchaseBuyer;
      case "unlinked":
        return {
          kind: "profile-required",
          email: standing.session.email,
        } satisfies PassPurchaseBuyer;
      case "linked": {
        const contacts = yield* CustomerAccountContactService;
        const contact = yield* contacts.linkedContact({
          ...standing.account,
          email: standing.session.email,
        });
        return contact
          ? ({
              kind: "linked",
              name: contact.name,
              email: contact.email,
            } satisfies PassPurchaseBuyer)
          : ({ kind: "unavailable" } satisfies PassPurchaseBuyer);
      }
      default:
        yield* logStandingOutage(standing);
        return { kind: "unavailable" } satisfies PassPurchaseBuyer;
    }
  }
);
