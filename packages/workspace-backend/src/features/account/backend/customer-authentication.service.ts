import type { CustomerAccountAccessError } from "@deskohub/workspace-domain/features/account/customer-account";
import { Context, type Effect } from "effect";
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
>()("@deskohub-workspace/account/CustomerAuthentication") {}
