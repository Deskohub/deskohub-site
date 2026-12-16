import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@deskohub/workspace-domain/features/account/customer-account";
import type { Account, BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { Effect, Option, Predicate, Redacted, Schema } from "effect";
import { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";
import type { GoogleSignInCredentials } from "./google-sign-in-configuration";
import {
  findReviewAccountCredential,
  type ReviewAccountCredential,
} from "./review-account-credentials";

/**
 * Google sign-in: Better Auth's Google provider with the standard redirect
 * flow (`POST /sign-in/social`, then `/callback/google`). It is on only when
 * the deployment has both OAuth client credentials. Google proves only the
 * addresses it is authoritative for, so a new login or a link to an existing
 * login needs a verified Gmail address or a Google Workspace address on the
 * account's own hosted domain. Review logins never sign in with Google, and
 * no provider token is kept.
 */

export const googleProviderId = "google";

/**
 * The Better Auth social providers for these credentials. The login keeps no
 * Google name or picture: the profile lives in Dotypos and avatars in
 * Cloudinary. Only the redirect flow signs in; an ID token posted by a client
 * is refused.
 */
export const googleSocialProviders = (
  credentials: GoogleSignInCredentials | undefined
): NonNullable<BetterAuthOptions["socialProviders"]> =>
  credentials === undefined
    ? {}
    : {
        google: {
          clientId: credentials.clientId,
          clientSecret: Redacted.value(credentials.clientSecret),
          prompt: "select_account",
          disableIdTokenSignIn: true,
          mapProfileToUser: () => ({ name: "", image: undefined }),
        },
      };

/** Consumer Google accounts, whose addresses Google itself issues. */
export const googleConsumerEmailDomains = ["gmail.com", "googlemail.com"];

/**
 * Whether Google is authoritative for the address: a Gmail address, or a
 * Google Workspace address on the account's hosted domain (`hd`). Any other
 * Google account can carry an address Google verified once but doesn't own.
 */
export const isAuthoritativeGoogleAddress = (
  email: string,
  hostedDomain: string | undefined
): boolean => {
  const address = email.trim().toLowerCase();
  const separator = address.lastIndexOf("@");
  if (separator <= 0 || separator === address.length - 1) return false;
  const domain = address.slice(separator + 1);
  return (
    googleConsumerEmailDomains.includes(domain) ||
    (hostedDomain !== undefined && hostedDomain.toLowerCase() === domain)
  );
};

/** Why a Google identity may not sign in; the error callback receives it. */
export const googleSignInRefusals = {
  emailNotVerified: "google_email_not_verified",
  emailNotAuthoritative: "google_email_not_authoritative",
  reviewAccount: "google_review_account",
} as const;

const googleProfileSchema = Schema.Struct({
  email_verified: Schema.optional(Schema.Unknown),
  hd: Schema.optional(Schema.Unknown),
});

type ValidateUserInfo = NonNullable<
  NonNullable<BetterAuthOptions["user"]>["validateUserInfo"]
>;
type ValidateUserInfoInput = Parameters<ValidateUserInfo>[0];

const decodeAccountId = (userId: string | undefined) =>
  Option.flatMap(
    Option.fromNullishOr(userId),
    Schema.decodeOption(customerAccountIdSchema)
  );

const isReviewLogin = (
  accountId: Option.Option<CustomerAccountId>,
  email: string,
  reviewAccountCredentials: readonly ReviewAccountCredential[]
) =>
  findReviewAccountCredential(reviewAccountCredentials, email) !== undefined
    ? Effect.succeed(true)
    : Option.match(accountId, {
        onNone: () => Effect.succeed(false),
        onSome: (id) =>
          Effect.flatMap(ReviewAccounts, (reviewAccounts) =>
            reviewAccounts.isReviewAccount(id)
          ),
      });

/** Whether Better Auth is deciding a Google identity. */
export const isGoogleSignIn = (source: ValidateUserInfoInput["source"]) =>
  source.method === "oauth" && source.oauth?.providerId === googleProviderId;

/**
 * Decides whether a Google identity may sign in. Google must report the
 * address verified. A review login, by allowlisted address or by account,
 * signs in only with its password. Signing in to an already linked login
 * needs nothing more; creating a login or linking Google to an existing one
 * by its address needs an address Google is authoritative for.
 *
 * Every other sign-in method passes untouched.
 */
export const decideGoogleUserInfo = Effect.fn(
  "WorkspaceAuth.decideGoogleUserInfo"
)(function* ({
  input: { user, source },
  reviewAccountCredentials,
}: {
  readonly input: ValidateUserInfoInput;
  readonly reviewAccountCredentials: readonly ReviewAccountCredential[];
}) {
  if (
    source.method !== "oauth" ||
    source.oauth?.providerId !== googleProviderId
  ) {
    return undefined;
  }
  const profile = Option.getOrElse(
    Schema.decodeUnknownOption(googleProfileSchema)(source.oauth.profile ?? {}),
    () => ({ email_verified: undefined, hd: undefined })
  );
  const email = user.email;
  if (
    profile.email_verified !== true ||
    !Predicate.isString(email) ||
    email.trim() === ""
  ) {
    return { error: googleSignInRefusals.emailNotVerified };
  }
  if (
    yield* isReviewLogin(
      decodeAccountId(user.id),
      email,
      reviewAccountCredentials
    )
  ) {
    return { error: googleSignInRefusals.reviewAccount };
  }
  if (source.action === "sign-in") return undefined;
  return isAuthoritativeGoogleAddress(
    email,
    Predicate.isString(profile.hd) ? profile.hd : undefined
  )
    ? undefined
    : { error: googleSignInRefusals.emailNotAuthoritative };
});

/** The only fields a Google sign-in request may carry. */
const googleSignInBodyFields = new Set([
  "provider",
  "callbackURL",
  "errorCallbackURL",
  "disableRedirect",
]);

const googleSignInBodySchema = Schema.Struct({
  provider: Schema.Literal(googleProviderId),
  callbackURL: Schema.String,
  errorCallbackURL: Schema.optional(Schema.String),
  disableRedirect: Schema.optional(Schema.Boolean),
});

/** A URL, absolute or relative, that resolves to the given origin. */
const isSameOriginURL = (url: string, origin: string) => {
  const resolved = URL.parse(url, origin);
  return resolved !== null && resolved.origin === origin;
};

const makeProviderNotFoundError = () =>
  new APIError("NOT_FOUND", {
    code: "PROVIDER_NOT_FOUND",
    message: "Provider not found",
  });

const makeRedirectRequiredError = () =>
  new APIError("BAD_REQUEST", {
    code: "GOOGLE_REDIRECT_REQUIRED",
    message: "Google sign-in uses the redirect flow.",
  });

const makeInvalidSignInRequestError = () =>
  new APIError("BAD_REQUEST", {
    code: "INVALID_SIGN_IN_REQUEST",
    message:
      "Only the provider, callback URL, error callback URL, and redirect choice are accepted.",
  });

const makeInvalidCallbackURLError = (
  code: "INVALID_CALLBACK_URL" | "INVALID_ERROR_CALLBACK_URL"
) =>
  new APIError("FORBIDDEN", {
    code,
    message: "The callback must return to this site.",
  });

/**
 * Screens a `/sign-in/social` request before it reaches Better Auth: Google
 * must be on and the only provider asked for, the body carries only the
 * provider, the callback URLs, and the redirect choice, and both callbacks
 * return to this deployment's own origin, where the session cookie is set.
 * A client-held ID token is refused: the redirect flow is the only one the
 * account rules cover.
 */
export const screenGoogleSignInRequest = Effect.fn(
  "WorkspaceAuth.screenGoogleSignInRequest"
)(function* ({
  enabled,
  body,
  origin,
}: {
  readonly enabled: boolean;
  readonly body: unknown;
  readonly origin: string;
}) {
  const fields = Predicate.isObject(body) ? body : {};
  if (!enabled || fields.provider !== googleProviderId) {
    return yield* Effect.fail(makeProviderNotFoundError());
  }
  if (Object.hasOwn(fields, "idToken")) {
    return yield* Effect.fail(makeRedirectRequiredError());
  }
  if (!Object.keys(fields).every((key) => googleSignInBodyFields.has(key))) {
    return yield* Effect.fail(makeInvalidSignInRequestError());
  }
  const request = yield* Schema.decodeUnknownEffect(googleSignInBodySchema)(
    fields
  ).pipe(Effect.mapError(makeInvalidSignInRequestError));
  if (!isSameOriginURL(request.callbackURL, origin)) {
    return yield* Effect.fail(
      makeInvalidCallbackURLError("INVALID_CALLBACK_URL")
    );
  }
  if (
    request.errorCallbackURL !== undefined &&
    !isSameOriginURL(request.errorCallbackURL, origin)
  ) {
    return yield* Effect.fail(
      makeInvalidCallbackURLError("INVALID_ERROR_CALLBACK_URL")
    );
  }
});

/** Provider token fields Better Auth writes on an OAuth account row. */
const providerTokenFields = [
  "accessToken",
  "refreshToken",
  "idToken",
  "accessTokenExpiresAt",
  "refreshTokenExpiresAt",
  "scope",
] as const;

type ProviderTokenField = (typeof providerTokenFields)[number];

/**
 * An account row write without provider tokens: Workspace never calls Google
 * on a customer's behalf, so an OAuth account keeps only the Google account's
 * subject. A new OAuth row gets every token field cleared; an update clears
 * the token fields it writes. Credential rows (review logins) keep their
 * password hash and carry no tokens.
 */
export const withoutProviderTokens = <Row extends Partial<Account>>(
  account: Row,
  write: "create" | "update"
): Omit<Row, ProviderTokenField> &
  Partial<Pick<Account, ProviderTokenField>> => {
  if (account.providerId === "credential") return account;
  const cleared = providerTokenFields.filter(
    (field) => write === "create" || Object.hasOwn(account, field)
  );
  return {
    ...account,
    ...Object.fromEntries(cleared.map((field) => [field, null])),
  };
};

/**
 * `GET /google/status` answers `{ enabled }`, whether this deployment signs in
 * with Google, so the website and the app show the button only when it
 * works. It needs no session and answers `no-store`.
 */
export const googleSignIn = ({ enabled }: { readonly enabled: boolean }) =>
  ({
    id: "google-sign-in",
    endpoints: {
      googleSignInStatus: createAuthEndpoint(
        "/google/status",
        { method: "GET", metadata: { noStore: true } },
        async (ctx) => ctx.json({ enabled })
      ),
    },
  }) satisfies BetterAuthPlugin;
