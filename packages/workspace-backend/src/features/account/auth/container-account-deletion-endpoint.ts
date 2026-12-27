import { Effect, Layer, Option } from "effect";
import { captureRequestedAnonymisation } from "../backend/requested-person-anonymisation";
import {
  AccountDeletionAuthority,
  CustomerAccountDeletionEndpoint,
  type DeleteUserThroughBetterAuth,
  makeCustomerAccountDeletionEndpoint,
} from "./delete-account-endpoint";

const containerEndpoint = (
  call: (deleteUser: DeleteUserThroughBetterAuth) => DeleteUserThroughBetterAuth
) =>
  Layer.unwrap(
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
          makeCustomerAccountDeletionEndpoint(call(deleteUser)),
      })
    )
  );

/**
 * The container Better Auth instance's delete-user endpoint. Without one the
 * session read already fails, so a deletion reports a retryable failure.
 */
export const ContainerAccountDeletionEndpoint = containerEndpoint(
  (deleteUser) => deleteUser
);

/**
 * The same endpoint for an RPC, which no forwarded exchange captures: its
 * own answer names the deleted account whose person the website anonymises.
 */
export const RpcAccountDeletionEndpoint = containerEndpoint(
  (deleteUser) => async (headers) =>
    (await captureRequestedAnonymisation(() => deleteUser(headers))).result
);
