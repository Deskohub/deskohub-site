import { hasVerifiedActiveLogin } from "./verified-active-login";

export {
  findEntryPackPurchasePartyContacts,
  findPurchaseLoginEmail,
} from "./purchase-party-contacts";
export { hasVerifiedActiveLogin };

import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { and, eq, isNull } from "drizzle-orm";
import { Data, Effect, Option } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../db/database.service";
import { authUser } from "../../../db/schema/auth";
import { customerAccounts } from "../../../db/schema/customer-accounts";
import { ensureCustomerAccount } from "./ensure-customer-account";

type ActiveCustomerAccount = {
  readonly accountId: CustomerAccountId;
  /** The login email, as stored. */
  readonly email: string;
};

/**
 * Finds the active account that signs in with `email`, with its stored login
 * email. Accounts with an unverified email or a pending deletion yield none.
 */
export const findActiveCustomerAccountByEmail = Effect.fn(
  "CustomerAccount.findActiveByEmail"
)(function* (email: string) {
  const { db } = yield* WorkspaceDatabase;
  const [row] = yield* db
    .select({ id: authUser.id, email: authUser.email })
    .from(authUser)
    .where(
      and(
        // Better Auth stores login emails lowercased.
        eq(authUser.email, email.trim().toLowerCase()),
        eq(authUser.emailVerified, true),
        isNull(authUser.deletionRequestedAt)
      )
    )
    .limit(1);
  return Option.fromNullishOr(row).pipe(
    Option.map(
      (account): ActiveCustomerAccount => ({
        accountId: customerAccountIdSchema.make(account.id),
        email: account.email,
      })
    )
  );
});

/**
 * The holder a pass is about to name. `newLoginEmail` marks one whose address
 * has no login yet: `admitPassHolder` creates it, under this account id.
 */
export type PassHolder = {
  readonly accountId: CustomerAccountId;
  readonly newLoginEmail?: string;
};

/**
 * Chooses the holder for a pass given to `email`, without creating anything:
 * a pass can still be refused. Undefined when the address's login is being
 * deleted.
 */
export const choosePassHolder = Effect.fn("CustomerAccount.choosePassHolder")(
  function* (email: string) {
    const { db } = yield* WorkspaceDatabase;
    const newLoginEmail = email.trim().toLowerCase();
    const [login] = yield* db
      .select({ id: authUser.id })
      .from(authUser)
      .where(eq(authUser.email, newLoginEmail));
    if (!login) {
      const accountId = customerAccountIdSchema.make(crypto.randomUUID());
      return { accountId, newLoginEmail } satisfies PassHolder;
    }
    const accountId = yield* findPassHolderAccount(email);
    return accountId ? ({ accountId } satisfies PassHolder) : undefined;
  }
);

/** A pass can name a holder before the holder verifies their login. */
export const findPassHolderAccount = Effect.fn(
  "CustomerAccount.findPassHolder"
)(function* (email: string) {
  const { db } = yield* WorkspaceDatabase;
  const [holder] = yield* db
    .select({ id: customerAccounts.id })
    .from(authUser)
    .innerJoin(customerAccounts, eq(customerAccounts.id, authUser.id))
    .where(
      and(
        eq(authUser.email, email.trim().toLowerCase()),
        isNull(authUser.deletionRequestedAt),
        isNull(customerAccounts.deletedAt)
      )
    );
  return holder?.id;
});

/**
 * Holds the login of an account the caller's transaction is about to name as
 * a pass holder, so the unused-login cleanup can't remove it before the
 * transaction commits. False when the login is already gone or its deletion
 * is requested.
 */
export const holdPassHolderAccount = Effect.fn(
  "CustomerAccount.holdPassHolder"
)(function* (accountId: CustomerAccountId) {
  const { db } = yield* WorkspaceTransaction;
  const [held] = yield* db
    .select({ id: customerAccounts.id })
    .from(customerAccounts)
    .innerJoin(authUser, eq(authUser.id, customerAccounts.id))
    .where(
      and(
        eq(customerAccounts.id, accountId),
        isNull(customerAccounts.deletedAt),
        isNull(authUser.deletionRequestedAt)
      )
    )
    .for("key share", { of: customerAccounts });
  return held !== undefined;
});

class LoginEmailAlreadyExists extends Data.TaggedError(
  "LoginEmailAlreadyExists"
) {}

/**
 * Reuse the holder's login, or provision an unverified one with no session or
 * Dotypos link. The caller's transaction owns both new records, so it must be
 * the one that records the pass: a refusal then leaves no login behind. A
 * second pass for the same new address waits here for the first to commit or
 * roll back.
 */
export const ensurePassHolderAccount = Effect.fn(
  "CustomerAccount.ensurePassHolder"
)(function* (
  email: string,
  newAccountId = customerAccountIdSchema.make(crypto.randomUUID())
) {
  yield* WorkspaceTransaction;
  const { transaction } = yield* WorkspaceDatabase;
  const existing = yield* findPassHolderAccount(email);
  if (existing && (yield* holdPassHolderAccount(existing))) return existing;

  return yield* transaction(
    Effect.gen(function* () {
      const { db } = yield* WorkspaceTransaction;
      yield* ensureCustomerAccount(newAccountId);
      const [created] = yield* db
        .insert(authUser)
        .values({
          id: newAccountId,
          email: email.trim().toLowerCase(),
          name: "",
        })
        .onConflictDoNothing({ target: authUser.email })
        .returning({ id: authUser.id });
      if (!created) return yield* new LoginEmailAlreadyExists();
      return newAccountId;
    })
  ).pipe(
    Effect.catchTag("LoginEmailAlreadyExists", () =>
      findPassHolderAccount(email)
    )
  );
});

/**
 * Admits the chosen holder in the transaction that records their pass.
 * Returns the account the pass names, which is another one when the address
 * got its login meanwhile. Undefined when the holder's login is gone.
 */
export const admitPassHolder = Effect.fn("CustomerAccount.admitPassHolder")(
  function* ({ accountId, newLoginEmail }: PassHolder) {
    if (newLoginEmail !== undefined)
      return yield* ensurePassHolderAccount(newLoginEmail, accountId);
    return (yield* holdPassHolderAccount(accountId)) ? accountId : undefined;
  }
);
