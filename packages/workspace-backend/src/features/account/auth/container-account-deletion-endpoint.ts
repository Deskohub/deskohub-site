import { Effect, Layer, Option } from "effect";
import {
  AccountDeletionAuthority,
  CustomerAccountDeletionEndpoint,
  makeCustomerAccountDeletionEndpoint,
} from "./delete-account-endpoint";

/**
 * The container Better Auth instance's delete-user endpoint. Without one the
 * session read already fails, so a deletion reports a retryable failure.
 */
export const ContainerAccountDeletionEndpoint = Layer.unwrap(
  Effect.map(
    Effect.serviceOption(AccountDeletionAuthority),
    Option.match({
      onNone: () =>
        Layer.succeed(CustomerAccountDeletionEndpoint, {
          deleteCurrentAccount: () =>
            Effect.succeed({
              status: "failed",
              code: "account.delete.unexpected",
            } as const),
        }),
      onSome: ({ deleteUser }) =>
        makeCustomerAccountDeletionEndpoint(deleteUser),
    })
  )
);
