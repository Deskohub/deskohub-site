import type { CustomerAccountAccessError } from "@deskohub/workspace-domain/features/account/customer-account";
import { Context, Effect, Layer } from "effect";
import type { CustomerAccountSession } from "../auth/customer-account-session";

export type { CustomerAccountSession };

interface ICustomerAuthentication {
  readonly currentUser: Effect.Effect<
    CustomerAccountSession | null,
    CustomerAccountAccessError
  >;
}

export class CustomerAuthentication extends Context.Service<
  CustomerAuthentication,
  ICustomerAuthentication
>()("@deskohub-workspace/account/CustomerAuthentication") {
  /**
   * No browser session, for work outside any customer request, such as a
   * worker job or a Better Auth hook that already identified the account.
   */
  static NoSession = Layer.succeed(this, {
    currentUser: Effect.succeed(null),
  });
}
