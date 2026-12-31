import { CustomerAccountAccessError } from "@deskohub/workspace-domain/features/account/customer-account";
import type {
  AccountAgentConsent,
  AccountAgentConsentRequest,
} from "@deskohub/workspace-rpc";
import { Effect, Option } from "effect";
import { catchRecoverableCause } from "../../shared/recoverable-cause";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { administratorAccessFor } from "../administrators/backend/current-administrator";
import { ContainerAccountReaders } from "./auth/container-auth";
import { callerSession } from "./auth/rpc-session";
import { CustomerAgentClientDirectory } from "./backend/auth/customer-agent-client-directory.service";

const readClientFromHost = Effect.fnUntraced(function* (
  readers: ContainerAccountReaders["Service"],
  clientId: string
): Effect.fn.Return<AccountAgentConsent["client"]> {
  if (readers === null) {
    yield* Effect.logWarning(
      "Customer agent client directory is not configured in the API.",
      { code: "account.agent-consent.client-directory-unconfigured" }
    );
    return { status: "unavailable" };
  }
  return yield* Effect.flatMap(CustomerAgentClientDirectory, (directory) =>
    directory.find(clientId)
  ).pipe(
    Effect.provide(readers),
    Effect.map((found): AccountAgentConsent["client"] =>
      Option.match(found, {
        onNone: () => ({ status: "unknown" }),
        onSome: ({ name, host }) => ({
          status: "found",
          client: { name, ...(host && { host }) },
        }),
      })
    ),
    catchRecoverableCause(() =>
      Effect.logWarning(
        "Customer agent client lookup failed on the consent page.",
        { code: "account.agent-consent.client" }
      ).pipe(Effect.as({ status: "unavailable" } as const))
    )
  );
});

/**
 * The signed-in customer's assistant-consent decision reads on the installed
 * API: re-verifies the authenticated caller first, then reads only the public
 * client display fields from this host's directory and (only when
 * administration is requested) whether this account holds the administrator
 * grant in this API's database.
 */
export const readAgentConsent = Effect.fn("account.readAgentConsent")(
  function* (request: AccountAgentConsentRequest) {
    const session = yield* callerSession.pipe(
      Effect.catchTag("CallerEmailUnverified", () =>
        Effect.fail(
          new CustomerAccountAccessError({ reason: "unverified-email" })
        )
      )
    );
    if (session === null) {
      return yield* new CustomerAccountAccessError({
        reason: "unauthenticated",
      });
    }
    if (session.deletionPending) {
      return yield* new CustomerAccountAccessError({
        reason: "link-required",
        linkReason: "deletion-requested",
      });
    }

    const readers = yield* ContainerAccountReaders;
    // Even a raw role row for a shared review account confers no authority.
    const administrator =
      request.administration && !session.review
        ? administratorAccessFor({
            accountId: session.customer.accountId,
            email: session.customer.email,
            deletionRequested: session.deletionPending,
          }).pipe(
            Effect.map((access) => access.kind === "administrator"),
            Effect.provide(AccountRoleGrants.Default),
            catchRecoverableCause(() =>
              Effect.logWarning(
                "Administrator grant check failed on the consent page.",
                { code: "account.agent-consent.administrator" }
              ).pipe(Effect.as("unavailable" as const))
            )
          )
        : Effect.succeed(false);
    return yield* Effect.all(
      { client: readClientFromHost(readers, request.clientId), administrator },
      { concurrency: "unbounded" }
    );
  }
);
