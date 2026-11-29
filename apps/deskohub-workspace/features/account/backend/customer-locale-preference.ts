import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { authUser } from "@/db/schema/auth";
import type { Locale } from "@/features/i18n";
import {
  type CustomerAccountAccessError,
  type CustomerAccountId,
  mapCustomerAccountFailure,
} from "../customer-account";
import { CustomerAccountSections } from "./customer-account-sections";

/*
 * The customer's locale preference is the nullable `locale` field on the
 * Better Auth user. It is both the email language and the signed-in site
 * locale. Account creation sets it in the user insert; an account created
 * before the field existed has none until its next sign-in or an explicit
 * save. Readers get it from the authoritative session
 * (`CustomerAccountSession.localePreference`), not from here.
 */

/**
 * Saves the signed-in customer's locale preference in the account's section.
 * The section re-reads the session only after the lock is held, so a session
 * that expires or is revoked while the saver waits can never write, and a
 * deletion-marked account is rejected. A failed write is the fixed, non-PII
 * `account-locale-preference.write` cause; the section's own failures pass
 * through.
 */
export const saveAccountLocalePreference = (
  accountId: CustomerAccountId,
  locale: Locale
): Effect.Effect<
  void,
  CustomerAccountAccessError,
  WorkspaceDatabase | CustomerAccountSections
> =>
  Effect.gen(function* () {
    const { db } = yield* WorkspaceDatabase;
    const sections = yield* CustomerAccountSections;
    yield* sections.withActiveAccount(
      accountId,
      db
        .update(authUser)
        .set({ locale })
        .where(eq(authUser.id, accountId))
        .pipe(
          Effect.mapError(
            mapCustomerAccountFailure("account-locale-preference.write")
          )
        ),
      { recheck: "session" }
    );
  }).pipe(Effect.withSpan("CustomerLocalePreference.save"));

export {
  captureAccountLocalePreference,
  lookupMagicLinkDeliveryLocale,
  type MagicLinkLocaleLookup,
} from "@deskohub/workspace-backend/features/account/auth/customer-locale-preference";
