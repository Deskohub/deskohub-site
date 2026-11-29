import {
  type SupportedLocale as Locale,
  supportedLocales as locales,
} from "@deskohub/i18n/locale-registry";
import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@deskohub/workspace-domain/features/account/customer-account";
import type { User as BetterAuthUser } from "better-auth";
import { Data, Effect, Option, Schema } from "effect";
import isEmail from "validator/lib/isEmail.js";

const accountEmail = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(255),
  Schema.makeFilter((email) => isEmail(email))
);

export type AuthoritySession = {
  readonly user: BetterAuthUser;
  readonly session?: {
    readonly createdAt: Date;
    readonly signedInWithCredential?: boolean | null;
  };
} | null;

/**
 * The closed account-domain view of an authoritative Better Auth session.
 * Better Auth user, provider, and session field types never cross this
 * adapter, so domain code sees only these facts.
 */
export type CustomerAccountSession = {
  readonly accountId: CustomerAccountId;
  readonly email: string;
  readonly deletionRequested: boolean;
  /** The account's saved name; `null` when it is blank. */
  readonly displayName: string | null;
  /** When the account was created, as Better Auth recorded it. */
  readonly accountCreatedAt: Temporal.Instant;
  /** When the account was last updated, as Better Auth recorded it. */
  readonly accountUpdatedAt: Temporal.Instant;
  /** When the presented session authenticated a credential, if recorded. */
  readonly verifiedSignInAt?: Temporal.Instant;
  /**
   * The saved locale preference on the account. Absent for an account that
   * has none yet; never defaulted.
   */
  readonly localePreference?: Locale;
};

const decodeLocalePreference = Schema.decodeUnknownOption(
  Schema.Literals(locales)
);

export class CustomerSessionDecodeError extends Data.TaggedError(
  "CustomerSessionDecodeError"
)<{
  readonly reason: "unauthenticated" | "unverified-email" | "unavailable";
}> {}

const accessError = (reason: CustomerSessionDecodeError["reason"]) =>
  new CustomerSessionDecodeError({ reason });

/**
 * Better Auth's account timestamp as a domain instant. A value that is not a
 * valid date fails closed as an unavailable session instead of a defect.
 */
const accountInstant = (value: Date) =>
  Effect.try({
    try: () => Temporal.Instant.fromEpochMilliseconds(value.getTime()),
    catch: () => accessError("unavailable"),
  });

export const decodeCustomerAccountSession = (
  session: AuthoritySession
): Effect.Effect<CustomerAccountSession | null, CustomerSessionDecodeError> =>
  Effect.gen(function* () {
    if (!session) return null;

    const accountId = Option.getOrUndefined(
      Schema.decodeOption(customerAccountIdSchema)(session.user.id)
    );
    const email = Option.getOrUndefined(
      Schema.decodeOption(accountEmail)(session.user.email)
    );
    if (!accountId || !email) {
      return yield* accessError("unauthenticated");
    }
    if (session.user.emailVerified !== true) {
      return yield* accessError("unverified-email");
    }

    const localePreference = Option.getOrUndefined(
      decodeLocalePreference(
        "locale" in session.user ? session.user.locale : undefined
      )
    );
    const accountCreatedAt = yield* accountInstant(session.user.createdAt);
    const accountUpdatedAt = yield* accountInstant(session.user.updatedAt);
    const verifiedSignInAt =
      session.session?.signedInWithCredential === true
        ? yield* accountInstant(session.session.createdAt)
        : undefined;

    return {
      accountId,
      email,
      deletionRequested:
        "deletionRequestedAt" in session.user &&
        session.user.deletionRequestedAt != null,
      displayName: session.user.name.trim() === "" ? null : session.user.name,
      accountCreatedAt,
      accountUpdatedAt,
      ...(verifiedSignInAt && { verifiedSignInAt }),
      ...(localePreference && { localePreference }),
    } satisfies CustomerAccountSession;
  });
