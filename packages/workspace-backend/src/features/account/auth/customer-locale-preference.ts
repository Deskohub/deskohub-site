import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { and, eq, isNull } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { authUser } from "../../../db/schema/auth";

/**
 * Records the sign-in locale for an account that has no preference yet. The
 * update only matches a null locale, so a retried or racing sign-in never
 * overwrites a saved preference.
 */
export const captureAccountLocalePreference = (
  accountId: CustomerAccountId,
  locale: Locale
): Effect.Effect<void, EffectDrizzleQueryError, WorkspaceDatabase> =>
  Effect.flatMap(WorkspaceDatabase, ({ db }) =>
    db
      .update(authUser)
      .set({ locale })
      .where(and(eq(authUser.id, accountId), isNull(authUser.locale)))
  ).pipe(Effect.asVoid, Effect.withSpan("CustomerLocalePreference.capture"));

/**
 * The closed outcome of the pre-delivery magic-link locale lookup. Only a
 * verified existing account with a saved preference yields a locale; every
 * other shape stays distinguishable so the caller can choose its fallback.
 */
export type MagicLinkLocaleLookup =
  | { readonly kind: "pre-account" }
  | { readonly kind: "unverified-email" }
  | { readonly kind: "account"; readonly locale: Locale }
  | { readonly kind: "account-locale-missing" }
  | { readonly kind: "read-failed" };

const findMagicLinkRecipient = Effect.fn(
  "CustomerLocalePreference.lookupMagicLinkDeliveryLocale"
)(function* (email: string) {
  const { db } = yield* WorkspaceDatabase;
  const [row] = yield* db
    .select({ emailVerified: authUser.emailVerified, locale: authUser.locale })
    .from(authUser)
    .where(eq(authUser.email, email))
    .limit(1);
  if (!row) return { kind: "pre-account" } as const;
  if (!row.emailVerified) return { kind: "unverified-email" } as const;
  if (!row.locale) return { kind: "account-locale-missing" } as const;
  return { kind: "account", locale: row.locale } as const;
});

/**
 * Resolves the magic-link email locale for one recipient address from the
 * Better Auth user, if any. The lookup never fails: an operational read
 * failure is its own outcome so the delivery path can distinguish it from a
 * recipient without an account.
 */
export const lookupMagicLinkDeliveryLocale = (
  email: string
): Effect.Effect<MagicLinkLocaleLookup, never, WorkspaceDatabase> =>
  findMagicLinkRecipient(email).pipe(
    Effect.orElseSucceed((): MagicLinkLocaleLookup => ({ kind: "read-failed" }))
  );
