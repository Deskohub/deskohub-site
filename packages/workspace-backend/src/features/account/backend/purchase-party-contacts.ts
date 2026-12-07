import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { authUser } from "../../../db/schema/auth";
import { customerAccounts } from "../../../db/schema/customer-accounts";

/** Reads a purchase party's current login contact. The caller authorizes access to the order. */
export const findPurchaseLoginEmail = Effect.fn(
  "CustomerAccount.findPurchaseLoginEmail"
)(function* (accountId: CustomerAccountId) {
  const { db } = yield* WorkspaceDatabase;
  const [login] = yield* db
    .select({ email: authUser.email })
    .from(authUser)
    .where(
      and(eq(authUser.id, accountId), isNull(authUser.deletionRequestedAt))
    );
  return login?.email;
});

/** Reads contact data for the parties to purchases the caller has authorized. */
export const findEntryPackPurchasePartyContacts = Effect.fn(
  "CustomerAccount.findEntryPackPurchasePartyContacts"
)(function* (accountIds: readonly CustomerAccountId[]) {
  const contacts = new Map<
    CustomerAccountId,
    {
      email: string;
      name: string | null;
      locale: Locale | null;
      dotyposCustomerId: (typeof customerAccounts.$inferSelect)["dotyposCustomerId"];
    }
  >();
  if (accountIds.length === 0) return contacts;

  const { db } = yield* WorkspaceDatabase;
  const rows = yield* db
    .select({
      id: customerAccounts.id,
      dotyposCustomerId: customerAccounts.dotyposCustomerId,
      email: authUser.email,
      name: authUser.name,
      locale: authUser.locale,
    })
    .from(customerAccounts)
    .innerJoin(authUser, eq(authUser.id, customerAccounts.id))
    .where(
      and(
        inArray(customerAccounts.id, [...new Set(accountIds)]),
        isNull(customerAccounts.deletedAt),
        isNull(authUser.deletionRequestedAt)
      )
    );
  for (const { id, name, ...row } of rows) {
    const displayName = name.trim();
    contacts.set(id, {
      ...row,
      name: displayName && !displayName.includes("@") ? displayName : null,
    });
  }
  return contacts;
});
