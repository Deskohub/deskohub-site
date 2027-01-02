import { expo } from "@better-auth/expo";
import {
  getAuthenticatorName,
  type PasskeyOptions,
  passkey,
} from "@better-auth/passkey";
import {
  baseLocale as defaultLocale,
  isSupportedLocale as isLocale,
  type SupportedLocale as Locale,
  supportedLocales as locales,
} from "@deskohub/i18n/locale-registry";
import { getLocaleFromPathname } from "@deskohub/i18n/pathname";
import { NextSignInEmailAt } from "@deskohub/workspace-customer-api/sign-in-email";
import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { nativeAppOrigin } from "@deskohub/workspace-domain/features/account/native-app";
import {
  APIError,
  type AuthContext,
  type BetterAuthOptions,
  type BetterAuthPlugin,
  betterAuth,
  type DBAdapter,
} from "better-auth";
import {
  createAuthMiddleware,
  getOAuthState,
  getSessionFromCtx,
  isAPIError,
} from "better-auth/api";
import { emailOTP, magicLink } from "better-auth/plugins";
import {
  Cause,
  Data,
  Effect,
  type Layer,
  Match,
  Option,
  Predicate,
  Schema,
} from "effect";
import type { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import type { AccountRoleGrants } from "../../administrators/backend/account-role-grants.service";
import { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";
import {
  guardCustomerAgentScopes,
  narrowCustomerAgentTokensOnConsent,
} from "./administration-scope-guard";
import type { PasskeyRelyingParty } from "./auth-hosts";
import {
  authOptions,
  betterAuthMagicLinkOptions,
  betterAuthSignInCodeOptions,
} from "./auth-options";
import {
  type CustomerAgentClientMetadataTransport,
  disabledCustomerAgentClientPaths,
  makeCustomerAgentAuthorizationPlugins,
} from "./customer-agent-authorization-server";
import {
  decideGoogleUserInfo,
  googleSignIn,
  googleSocialProviders,
  isGoogleSignIn,
  screenGoogleSignInRequest,
  withoutProviderTokens,
} from "./google-sign-in";
import type { GoogleSignInCredentials } from "./google-sign-in-configuration";
import { LoginLifecycleRecords } from "./login-lifecycle-records.service";
import {
  appSignInLocale,
  nativeSignIn,
  refuseMagicLinkAccountSwitch,
  refuseUnsupportedAppLocale,
  sendsNativeAppLink,
  signInEmailLinkFor,
} from "./native-sign-in";
import {
  findReviewAccountCredential,
  type ReviewAccountCredential,
} from "./review-account-credentials";
import {
  isConfiguredPassword,
  makeInvalidEmailOrPasswordError,
  provisionReviewLogin,
} from "./review-account-sign-in";
import type { RunAuthEffect, RunAuthEffectOrElse } from "./run-auth-effect";
import {
  issueSignInAttempt,
  recordSignInAttemptLink,
  signInAttempts,
} from "./sign-in-attempt";
import {
  claimSignInCode,
  claimSignInLink,
  dateSignInCodeRow,
  issueSignInCode,
  reserveSignInEmail,
} from "./sign-in-code";

/**
 * A sign-in email: the magic link and, while sign-in codes are on, the code
 * that signs in the same way.
 */
export type SignInEmail = Parameters<
  NonNullable<Parameters<typeof magicLink>[0]["sendMagicLink"]>
>[0] & { readonly code?: string };

export type MagicLinkSendFunction = (
  email: SignInEmail
) => Promise<void> | void;

/**
 * The capabilities the Workspace Better Auth hooks run against. Each hook
 * run that needs them provides `WorkspaceAuthConfig.services` inside its own
 * `runEffect`, so every run builds them once and decides each
 * release gate at most once.
 */
export type WorkspaceAuthHookServices =
  | AccountRoleGrants
  | LoginLifecycleRecords
  | ReviewAccounts
  | WorkspaceDatabaseAdvisoryLock;

export type WorkspaceAuthConfig = {
  readonly database: NonNullable<BetterAuthOptions["database"]>;
  readonly secrets: NonNullable<BetterAuthOptions["secrets"]>;
  readonly allowedHosts: readonly string[];
  readonly publicOrigin?: string;
  /** The customer-facing HTTPS origin whose `/app/` App Links open the app. */
  readonly nativeAppLinkOrigin: string;
  /** This deployment's passkey RP ID and origins, never the plugin default. */
  readonly passkeyRelyingParty: PasskeyRelyingParty;
  /** The canonical URL of this deployment's customer MCP server. */
  readonly customerMcpResource: string;
  /** Test-only stub for fetching agents' Client ID Metadata Documents. */
  readonly clientMetadataTransport?: CustomerAgentClientMetadataTransport;
  readonly httpsOnly: boolean;
  /**
   * The headers the host's trusted edge sets to the client address
   * (`trustedClientAddressHeaders`). Defaults to Vercel's.
   */
  readonly clientAddressHeaders?: readonly string[];
  /** The allowlisted review logins, from `REVIEW_ACCOUNT_CREDENTIALS`. */
  readonly reviewAccountCredentials: readonly ReviewAccountCredential[];
  /**
   * The Google OAuth client, from `GOOGLE_CLIENT_ID` and
   * `GOOGLE_CLIENT_SECRET`. Without it Google sign-in is off.
   */
  readonly googleSignIn?: GoogleSignInCredentials | undefined;
  readonly sendMagicLink: MagicLinkSendFunction;
  /** Provided to every hook run that reads a capability. */
  readonly services: Layer.Layer<WorkspaceAuthHookServices>;
  readonly runEffect: RunAuthEffect;
  readonly runEffectOrElse: RunAuthEffectOrElse;
  readonly cookiePlugin?: BetterAuthPlugin;
  readonly verifySignIn: (
    headers: Headers | undefined
  ) => Effect.Effect<void, unknown>;
  readonly passkeysEnabled: (
    headers: Headers | undefined
  ) => Effect.Effect<boolean>;
  readonly signInCodeEnabled: (
    headers: Headers | undefined
  ) => Effect.Effect<boolean>;
  readonly mirrorAnalyticsConsent: (input: {
    readonly accountId: CustomerAccountId;
    readonly cookieHeader: string;
    readonly locale: Locale;
  }) => Effect.Effect<void, unknown>;
  readonly deleteAccount: (
    accountId: CustomerAccountId
  ) => Effect.Effect<void, unknown>;
};

/** Both steps of adding a passkey; `login_passkeys` gates them. */
const passkeyRegistrationPaths = new Set([
  "/passkey/generate-register-options",
  "/passkey/verify-registration",
]);

/**
 * The email-OTP plugin serves only code sign-in. Codes are issued with the
 * magic link, so every other plugin endpoint stays unreachable over HTTP;
 * `check-verification-otp` would otherwise be a non-consuming guessing
 * oracle.
 */
const disabledSignInCodePaths = [
  "/email-otp/send-verification-otp",
  "/email-otp/check-verification-otp",
  "/email-otp/verify-email",
  "/email-otp/request-password-reset",
  "/forget-password/email-otp",
  "/email-otp/reset-password",
  "/email-otp/request-email-change",
  "/email-otp/change-email",
];

/**
 * Password sign-in serves only review logins, which the `/sign-in/email`
 * guard provisions. Nobody can sign up, reset, set, verify, or change a
 * password, change the login email, or list or unlink login methods over
 * HTTP. Better Auth matches these literally against the request path, so the
 * guard also refuses the parameterised reset route.
 */
const disabledPasswordPaths = [
  "/sign-up/email",
  "/request-password-reset",
  "/reset-password",
  "/reset-password/:token",
  "/change-password",
  "/verify-password",
  "/change-email",
  "/list-accounts",
  "/unlink-account",
];

/**
 * Google signs in only through `/sign-in/social` and its callback. Nobody can
 * link a provider to a signed-in login by hand, since the login email is
 * immutable and links follow the verified address; and no provider token is
 * kept, so the token endpoints stay unreachable too.
 */
const disabledSocialAccountPaths = [
  "/link-social",
  "/get-access-token",
  "/refresh-token",
  "/account-info",
];

/** The only body fields code sign-in accepts; none reach the user insert. */
const signInCodeBodyFields = new Set(["email", "otp", "callbackURL"]);

const magicLinkMetadataSchema = Schema.Struct({
  locale: Schema.optional(Schema.Literals(locales)),
});

const signInCodeMetadataSchema = Schema.Struct({
  signInCode: Schema.Boolean,
  nextSignInEmailAt: Schema.optional(Schema.String),
});

/**
 * The sign-in attempt of an email sent for the app callback. The
 * `/sign-in/magic-link` guard writes it on every send, `false` for the
 * others, so no client value survives.
 */
const signInAttemptMetadataSchema = Schema.Struct({
  signInAttempt: Schema.String,
});

const requestedSignInAttempt = (metadata: SignInEmail["metadata"]) =>
  Schema.decodeUnknownOption(signInAttemptMetadataSchema)(metadata).pipe(
    Option.map(({ signInAttempt }) => signInAttempt)
  );

/**
 * Whether the sign-in email carries a code. Only the server writes this
 * metadata: the `/sign-in/magic-link` guard overwrites any client value.
 */
const isSignInCodeRequested = (metadata: SignInEmail["metadata"]) =>
  Option.match(Schema.decodeUnknownOption(signInCodeMetadataSchema)(metadata), {
    onNone: () => false,
    onSome: ({ signInCode }) => signInCode,
  });

/**
 * The sign-in email response: whether the email carries a code and, while
 * codes are on, when the address takes its next email. The guard writes the
 * instant whenever codes are on; with codes off a client value may remain in
 * the metadata, so it is read only with the code.
 */
const signInEmailCompletion = (
  metadata: SignInEmail["metadata"]
): SignInEmailCompletion => {
  const code: SignInEmailCompletion = Option.match(
    Schema.decodeUnknownOption(signInCodeMetadataSchema)(metadata),
    {
      onNone: () => ({ status: true, signInCode: false }),
      onSome: ({ signInCode, nextSignInEmailAt }) =>
        signInCode && nextSignInEmailAt !== undefined
          ? { status: true, signInCode, nextSignInEmailAt }
          : { status: true, signInCode },
    }
  );
  return Option.match(requestedSignInAttempt(metadata), {
    onNone: () => code,
    onSome: (signInAttempt) => ({ ...code, signInAttempt }),
  });
};

const makeBotDetectedError = () =>
  new APIError("FORBIDDEN", {
    code: "BOT_DETECTED",
    message: "Automated request detected.",
  });

const makePasskeyRegistrationUnavailableError = () =>
  new APIError("FORBIDDEN", {
    code: "PASSKEY_REGISTRATION_UNAVAILABLE",
    message: "Passkeys can't be added right now.",
  });

const makePasskeyAccountMismatchError = () =>
  new APIError("FORBIDDEN", {
    code: "PASSKEY_ACCOUNT_MISMATCH",
    message: "This passkey belongs to a different account.",
  });

const makePasskeyUserVerificationRequiredError = () =>
  new APIError("FORBIDDEN", {
    code: "PASSKEY_USER_VERIFICATION_REQUIRED",
    message: "Confirming with a passkey requires user verification.",
  });

/** A shared app-directory review account must keep working. */
const makeReviewAccountDeletionRefusedError = () =>
  new APIError("FORBIDDEN", {
    code: "REVIEW_ACCOUNT_DELETION_REFUSED",
    message: "A review account can't be deleted.",
  });

/** Better Auth's response to a wrong or used code. */
const makeInvalidSignInCodeError = () =>
  new APIError("BAD_REQUEST", { code: "INVALID_OTP", message: "Invalid OTP" });

const makeSignInEmailLimitError = (nextSignInEmailAt: string) =>
  new APIError("TOO_MANY_REQUESTS", {
    code: "SIGN_IN_EMAIL_LIMIT_REACHED",
    message: "Too many sign-in emails were requested for this address.",
    nextSignInEmailAt,
  });

const encodeNextSignInEmailAt = Schema.encodeSync(NextSignInEmailAt);

/** The initiating site locale in the magic-link metadata, else the default. */
export const readMagicLinkLocale = (
  data: Parameters<MagicLinkSendFunction>[0]
): Locale =>
  Option.getOrUndefined(
    Schema.decodeOption(magicLinkMetadataSchema)(data.metadata ?? {})
  )?.locale ?? defaultLocale;

const authContextSchema = Schema.Struct({
  path: Schema.optional(Schema.String),
  query: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  body: Schema.optional(
    Schema.Struct({ callbackURL: Schema.optional(Schema.String) })
  ),
});

type ParsedAuthContext = {
  readonly path?: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: { readonly callbackURL?: string };
};

/**
 * Reads the site language from the auth request's localized callback URL:
 * the magic-link verify request carries it in its query, a code sign-in in
 * its body. Returns nothing when the callback is absent, unparseable, or
 * carries no locale.
 */
const callbackLocaleFromAuthContext = (
  ctx: ParsedAuthContext
): Locale | undefined => {
  const callbackURL =
    ctx.query?.callbackURL ?? ctx.body?.callbackURL ?? ctx.path;
  if (!callbackURL) return undefined;
  const parsed = URL.parse(callbackURL, "https://auth.internal.invalid");
  return parsed ? getLocaleFromPathname(parsed.pathname, locales) : undefined;
};

/**
 * The sign-in's locale: its localized callback URL's, else the app's locale
 * on its sign-in code or magic-link verification.
 */
const signInLocaleFromAuthContext = (
  ctx: Parameters<typeof appSignInLocale>[0]
): Locale | undefined =>
  callbackLocaleFromAuthContext(
    Option.getOrElse(decodeAuthContext(ctx), () => ({}))
  ) ?? appSignInLocale(ctx);

const oauthStateCallbackSchema = Schema.Struct({ callbackURL: Schema.String });

/**
 * The locale of the callback a Google sign-in started with. The callback
 * request carries only the OAuth code and state, so the callback URL comes
 * from the state Better Auth stored when the sign-in began.
 */
const oauthCallbackLocale = (ctx: { readonly path?: string } | null) =>
  ctx?.path === oauthCallbackPath
    ? Effect.tryPromise(() => getOAuthState()).pipe(
        Effect.map((state) =>
          Option.getOrUndefined(
            Option.flatMap(
              Schema.decodeUnknownOption(oauthStateCallbackSchema)(state),
              ({ callbackURL }) =>
                Option.fromNullishOr(
                  callbackLocaleFromAuthContext({ body: { callbackURL } })
                )
            )
          )
        ),
        Effect.orElseSucceed(() => undefined)
      )
    : Effect.undefined;

/**
 * The sign-in's locale: the request's own (see `signInLocaleFromAuthContext`),
 * else, on the OAuth callback, the locale of the callback the sign-in started
 * with.
 */
const resolveSignInLocale = (
  ctx:
    | (NonNullable<Parameters<typeof appSignInLocale>[0]> & {
        readonly path?: string;
      })
    | null
    | undefined
): Effect.Effect<Locale | undefined> => {
  const requestLocale = signInLocaleFromAuthContext(ctx);
  return requestLocale === undefined
    ? oauthCallbackLocale(ctx ?? null)
    : Effect.succeed(requestLocale);
};

/**
 * Captures the sign-in locale as the preference of an account that
 * has none, such as one created before preferences existed. The update never
 * overwrites a saved preference. A failure is logged with a fixed code and
 * never blocks the login: readers fall back without a preference, and the
 * next sign-in retries.
 */
const captureLocalePreference = (
  accountId: CustomerAccountId,
  locale: Locale
) =>
  Effect.flatMap(LoginLifecycleRecords, (records) =>
    records.captureLocalePreference(accountId, locale)
  ).pipe(
    Effect.catch(() =>
      Effect.logWarning(
        "Customer language preference capture failed; continuing the sign-in.",
        { code: "account-locale-preference.capture-failed" }
      )
    )
  );

/** Better Auth gave the login it is creating no usable account id. */
class CreatingAccountIdInvalidError extends Data.TaggedError(
  "CreatingAccountIdInvalidError"
)<Record<never, never>> {
  override readonly message =
    "The login being created has no valid account identifier.";
}

/** The deleting session's user id is not a customer account id. */
class DeletingAccountIdInvalidError extends Data.TaggedError(
  "DeletingAccountIdInvalidError"
)<Record<never, never>> {
  override readonly message =
    "The deleting session carried an invalid account identifier.";
}

/** The account id of a Better Auth user or session, when it is one of ours. */
const decodeAccountId = (userId: string) =>
  Option.getOrUndefined(Schema.decodeOption(customerAccountIdSchema)(userId));

/** The path of Better Auth's OAuth callback, which Google sign-in returns to. */
const oauthCallbackPath = "/callback/:id";

const verifiedSignInPaths = new Set([
  "/magic-link/verify",
  "/sign-in/email-otp",
  "/passkey/verify-authentication",
  "/sign-in/email",
  oauthCallbackPath,
]);

function recordEntryPackGiftSignIn(
  ctx: {
    readonly path: string;
    readonly context: Pick<AuthContext, "newSession" | "session">;
  },
  { services, runEffectOrElse }: WorkspaceAuthConfig
) {
  if (!verifiedSignInPaths.has(ctx.path)) return;
  // Better Auth sets newSession when it sets a cookie, including both new
  // sign-ins and refreshes during an existing-session read. A refresh keeps
  // the ID of the session the guard read. Handoffs use a separate endpoint.
  const signedIn = ctx.context.newSession;
  if (
    signedIn?.user.emailVerified !== true ||
    signedIn.session.id === ctx.context.session?.session.id
  ) {
    return;
  }
  const accountId = decodeAccountId(signedIn.user.id);
  if (!accountId || signedIn.session.userId !== accountId) return;

  return runEffectOrElse("account.sign-in.claim-entry-pack-gifts", {
    boundary: "route",
    failureCode: "account.sign-in.claim-entry-pack-gifts-failed",
    orElse: () => undefined,
  })(
    Effect.flatMap(LoginLifecycleRecords, (records) =>
      records.recordEntryPackGiftSignIn(
        accountId,
        Temporal.Instant.fromEpochMilliseconds(
          signedIn.session.createdAt.getTime()
        )
      )
    ).pipe(Effect.provide(services))
  );
}

/**
 * Better Auth sets `emailVerified` on an existing login only at its owner's
 * first verified sign-in, by email link or code. The login counts as created
 * then, not when a gift purchase provisioned it.
 */
const dateFirstVerifiedSignIn = (update: {
  readonly emailVerified?: boolean | undefined;
}) =>
  update.emailVerified === true
    ? Promise.resolve({ data: { createdAt: new Date() } })
    : Promise.resolve();

/** Decodes the auth request context, the hooks' I/O boundary. */
const decodeAuthContext = Schema.decodeUnknownOption(authContextSchema);

type GuardedAuthRequest = {
  readonly path: string;
  /** The HTTP request; a server-side `auth.api` call has none. */
  readonly request?: Request;
  readonly headers?: Headers;
  readonly body?: unknown;
  readonly query?: unknown;
  readonly json: (body: PasswordSignInStep) => unknown;
  readonly context: {
    readonly adapter: DBAdapter;
    readonly internalAdapter: AuthContext["internalAdapter"];
    readonly password: AuthContext["password"];
    readonly generateId: AuthContext["generateId"];
    readonly baseURL: AuthContext["baseURL"];
  };
};

type AuthRequestGuard = {
  readonly config: WorkspaceAuthConfig;
  readonly request: GuardedAuthRequest;
  /** The id of the login the request's session belongs to, if any. */
  readonly sessionUserId: () => Promise<string | undefined>;
};

/** The sign-in email response that sends a review login to its password. */
type PasswordSignInStep = {
  readonly status: true;
  readonly method: "password";
};

/**
 * BotID screens every sign-in email, code sign-in, and password sign-in. A
 * verification outage lets the request through; the per-IP rate limits still
 * apply, and so do the per-email limit and the attempt budget while sign-in
 * codes are on. Verified customer agents may sign in because a session still
 * needs the link or code from the customer's inbox, or a review login's
 * password.
 */
const verifySignInHuman = ({ config, request }: AuthRequestGuard) =>
  config
    .verifySignIn(request.headers)
    .pipe(Effect.mapError(makeBotDetectedError));

/** Whether the request's session belongs to a review account. */
const isReviewAccountSession = ({ sessionUserId }: AuthRequestGuard) =>
  Effect.promise(sessionUserId).pipe(
    Effect.map((userId) =>
      Option.fromNullishOr(
        userId === undefined ? undefined : decodeAccountId(userId)
      )
    ),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(false),
        onSome: (accountId) =>
          Effect.flatMap(ReviewAccounts, (reviewAccounts) =>
            reviewAccounts.isReviewAccount(accountId)
          ),
      })
    )
  );

/**
 * A release gate's decision for this run. The gate closes itself when PostHog
 * can't evaluate its flag; a read that fails beyond that, such as a gate that
 * can't be built, counts as closed too.
 */
const readGate = <Gate>(isOpen: Effect.Effect<boolean, never, Gate>) =>
  isOpen.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.logWarning("Release gate read failed; it counts as closed.", {
            code: "account.auth.release-gate-read-failed",
          }).pipe(Effect.as(false))
    )
  );

/**
 * Adding a passkey needs `login_passkeys` on; an unreadable flag counts as
 * off. Passkey sign-in never reads it, so turning the flag off locks no one
 * out. A review account signs in only with its password, so it never adds a
 * passkey.
 */
const requirePasskeyRegistration = (guard: AuthRequestGuard) =>
  readGate(guard.config.passkeysEnabled(guard.request.headers)).pipe(
    Effect.filterOrFail(Boolean, makePasskeyRegistrationUnavailableError),
    Effect.andThen(isReviewAccountSession(guard)),
    Effect.filterOrFail(
      (isReviewAccount) => !isReviewAccount,
      makePasskeyRegistrationUnavailableError
    ),
    Effect.when(
      Effect.succeed(passkeyRegistrationPaths.has(guard.request.path))
    )
  );

/**
 * `disabledPaths` misses the reset route's token form, which Better Auth
 * names by its pattern here; no reset can be requested, so it answers like
 * the disabled routes.
 */
const rejectPasswordResetToken = ({ request }: AuthRequestGuard) =>
  Effect.failSync(() => new APIError("NOT_FOUND")).pipe(
    Effect.when(Effect.succeed(request.path === "/reset-password/:token"))
  );

const hasProfileFields = ({ path, body }: GuardedAuthRequest) =>
  path === "/update-user" ||
  (path === "/sign-in/magic-link" &&
    Predicate.isObject(body) &&
    (Object.hasOwn(body, "name") || Object.hasOwn(body, "image")));

const rejectProfileFields = ({ request }: AuthRequestGuard) =>
  Effect.failSync(
    () =>
      new APIError("BAD_REQUEST", {
        message: "Profile fields are not accepted.",
      })
  ).pipe(Effect.when(Effect.succeed(hasProfileFields(request))));

const hasOnlySignInCodeFields = ({ body }: GuardedAuthRequest) =>
  !Predicate.isObject(body) ||
  Object.keys(body).every((field) => signInCodeBodyFields.has(field));

/** A code sign-in carries only the email, code, and callback URL. */
const screenSignInCode = (guard: AuthRequestGuard) =>
  Effect.succeed(guard.request).pipe(
    Effect.filterOrFail(
      hasOnlySignInCodeFields,
      () =>
        new APIError("BAD_REQUEST", {
          message: "Only the email, code, and callback URL are accepted.",
        })
    ),
    Effect.andThen(verifySignInHuman(guard))
  );

const magicLinkQuerySchema = Schema.Struct({ token: Schema.String });

/**
 * A magic link takes its email's claim before Better Auth consumes it. Better
 * Auth rejects a missing token after the hook.
 */
const claimMagicLink = ({ request }: AuthRequestGuard) =>
  Option.match(
    Schema.decodeUnknownOption(magicLinkQuerySchema)(request.query),
    {
      onNone: () => Effect.void,
      onSome: ({ token }) =>
        claimSignInLink({
          token,
          verifications: request.context.adapter,
          signInLinks: request.context.internalAdapter,
        }),
    }
  );

const signInEmailBodySchema = Schema.Struct({ email: Schema.String });

/** The review login of the request's email, if it names an allowlisted one. */
const requestedReviewLogin = ({ config, request }: AuthRequestGuard) =>
  Option.flatMap(
    Schema.decodeUnknownOption(signInEmailBodySchema)(request.body),
    ({ email }) =>
      Option.fromNullishOr(
        findReviewAccountCredential(config.reviewAccountCredentials, email)
      )
  );

/**
 * The per-email limit counts sign-in emails that carry a code, and answers
 * when the address takes its next one, on success and on refusal. Better
 * Auth rejects a missing or malformed email after the hook.
 */
const reserveSignInCodeEmail = ({ request }: AuthRequestGuard) =>
  Option.match(
    Schema.decodeUnknownOption(signInEmailBodySchema)(request.body),
    {
      onNone: () => Effect.succeedNone,
      onSome: ({ email }) =>
        reserveSignInEmail({
          verifications: request.context.adapter,
          email,
        }).pipe(
          Effect.map(({ admitted, nextSignInEmailAt }) => ({
            admitted,
            nextSignInEmailAt: encodeNextSignInEmailAt(nextSignInEmailAt),
          })),
          Effect.flatMap(({ admitted, nextSignInEmailAt }) =>
            admitted
              ? Effect.succeedSome(nextSignInEmailAt)
              : Effect.fail(makeSignInEmailLimitError(nextSignInEmailAt))
          )
        ),
    }
  );

/**
 * Evaluates `login_email_code` once for a sign-in email (fail closed) and
 * records the decision in the request metadata, replacing any client value,
 * so the email and the response follow one evaluation. While the flag is on,
 * the send also counts against the per-email limit, and the metadata records
 * when the address takes its next email. An email sent for the app callback
 * also gets its sign-in attempt there.
 */
const decideSignInCode = (guard: AuthRequestGuard) =>
  Effect.succeed(guard).pipe(
    Effect.bind("signInCode", () =>
      readGate(guard.config.signInCodeEnabled(guard.request.headers))
    ),
    Effect.bind("nextSignInEmailAt", ({ signInCode }) =>
      signInCode ? reserveSignInCodeEmail(guard) : Effect.succeedNone
    ),
    Effect.bind("signInAttempt", () =>
      Effect.sync(() =>
        sendsNativeAppLink(guard.request)
          ? issueSignInAttempt()
          : (false as const)
      )
    ),
    Effect.map(({ signInCode, nextSignInEmailAt, signInAttempt }) => ({
      context: {
        body: {
          metadata: {
            signInCode,
            nextSignInEmailAt: Option.getOrUndefined(nextSignInEmailAt),
            signInAttempt,
          },
        },
      },
    })),
    Effect.withSpan("WorkspaceAuth.decideSignInCode")
  );

/**
 * Every sign-in email request is BotID-checked, matching the client's
 * `protect` entry for this path. A review login's address gets the password
 * step instead: the response ends the request, so no link, code, or
 * verification row is created and no email is sent.
 */
const guardSignInEmail = (guard: AuthRequestGuard) =>
  verifySignInHuman(guard).pipe(
    Effect.andThen(
      Effect.suspend(() =>
        Option.match(requestedReviewLogin(guard), {
          onNone: () => decideSignInCode(guard),
          onSome: () =>
            Effect.sync(() =>
              guard.request.json({ status: true, method: "password" })
            ),
        })
      )
    )
  );

const passwordSignInBodySchema = Schema.Struct({ password: Schema.String });

/** Whether the password sign-in carries the review login's password. */
const hasConfiguredPassword = (
  { request }: AuthRequestGuard,
  credential: ReviewAccountCredential
) =>
  Option.match(
    Schema.decodeUnknownOption(passwordSignInBodySchema)(request.body),
    {
      onNone: () => false,
      onSome: ({ password }) => isConfiguredPassword(credential, password),
    }
  );

/**
 * Password sign-in is only for review logins with their configured password:
 * any other address or password gets Better Auth's invalid-credentials
 * answer before any lookup, even an address with a password on record. A
 * review login is provisioned or repaired first, then Better Auth's own
 * handler checks the password again and creates the session.
 * BotID runs first, matching the client's `protect` entry; rate limiting
 * already ran before the hook.
 */
const screenPasswordSignIn = (guard: AuthRequestGuard) =>
  verifySignInHuman(guard).pipe(
    Effect.andThen(
      Effect.suspend(() =>
        Option.match(requestedReviewLogin(guard), {
          onNone: () => Effect.fail(makeInvalidEmailOrPasswordError()),
          onSome: (credential) =>
            hasConfiguredPassword(guard, credential)
              ? provisionReviewLogin({
                  credential,
                  context: guard.request.context,
                  locale: callbackLocaleFromAuthContext(
                    Option.getOrElse(
                      decodeAuthContext(guard.request),
                      () => ({})
                    )
                  ),
                })
              : Effect.fail(makeInvalidEmailOrPasswordError()),
        })
      )
    ),
    Effect.withSpan("WorkspaceAuth.screenPasswordSignIn")
  );

/**
 * A Google sign-in returns to this deployment's own origin and carries only
 * the fields the account rules cover; BotID then screens it like every other
 * sign-in, before Better Auth stores the OAuth state.
 */
const screenSocialSignIn = (guard: AuthRequestGuard) =>
  screenGoogleSignInRequest({
    enabled: guard.config.googleSignIn !== undefined,
    body: guard.request.body,
    origin: new URL(guard.request.context.baseURL).origin,
  }).pipe(Effect.andThen(verifySignInHuman(guard)));

const guardSignInPath = (guard: AuthRequestGuard) =>
  Match.value(guard.request.path).pipe(
    Match.when("/sign-in/magic-link", () => guardSignInEmail(guard)),
    Match.when("/magic-link/verify", () =>
      refuseMagicLinkAccountSwitch(guard).pipe(
        Effect.andThen(claimMagicLink(guard))
      )
    ),
    Match.when("/sign-in/email-otp", () => screenSignInCode(guard)),
    Match.when("/sign-in/email", () => screenPasswordSignIn(guard)),
    Match.when("/sign-in/social", () => screenSocialSignIn(guard)),
    Match.orElse(() => Effect.void)
  );

/**
 * Rejects passkey registrations while passkeys are disabled (an unreadable
 * flag counts as disabled) or for a review account, any request carrying
 * profile fields, the password reset token route, code sign-ins carrying
 * anything beyond the email, code, and callback URL, and password sign-ins
 * outside the review logins, and an app sign-in naming an unsupported locale.
 */
const guardAuthRequest = (guard: AuthRequestGuard) =>
  Effect.succeed(guard).pipe(
    Effect.tap(requirePasskeyRegistration),
    Effect.tap(rejectProfileFields),
    Effect.tap(rejectPasswordResetToken),
    Effect.tap(({ request }) => refuseUnsupportedAppLocale(request)),
    Effect.flatMap(guardSignInPath),
    Effect.withSpan("WorkspaceAuth.guardRequest")
  );

type SignInEmailSend = {
  readonly sendMagicLink: MagicLinkSendFunction;
  readonly email: Omit<SignInEmail, "code">;
  /** The sign-in request's auth context; absent outside a request. */
  readonly context: AuthContext | undefined;
  readonly createSignInCode: (email: string) => Promise<string>;
};

/**
 * Issues the code when the request's decision says so. A code that can't be
 * stored fails the request: the response would otherwise promise a code the
 * email lacks.
 */
const issueRequestedSignInCode = ({
  email,
  context,
  createSignInCode,
}: SignInEmailSend) =>
  Option.fromNullishOr(context).pipe(
    Option.filter(() => isSignInCodeRequested(email.metadata)),
    Option.match({
      onNone: () => Effect.succeedNone,
      onSome: ({ adapter, internalAdapter }) =>
        issueSignInCode({
          email: email.email,
          token: email.token,
          verifications: adapter,
          signInCodes: internalAdapter,
          createSignInCode,
        }).pipe(
          Effect.tapError(({ code }) =>
            Effect.logWarning("Sign-in code issuance failed.", { code })
          ),
          Effect.map(Option.some)
        ),
    })
  );

/** Binds the email's link to the sign-in attempt the request's decision issued. */
const recordRequestedSignInAttempt = ({ email, context }: SignInEmailSend) =>
  Option.all({
    context: Option.fromNullishOr(context),
    attempt: requestedSignInAttempt(email.metadata),
  }).pipe(
    Option.match({
      onNone: () => Effect.void,
      onSome: ({ context: { adapter }, attempt }) =>
        recordSignInAttemptLink({ rows: adapter, token: email.token, attempt }),
    })
  );

/**
 * Sends the sign-in email, adding a code when the request's decision says so,
 * and binds its link to the request's sign-in attempt.
 */
const sendSignInEmail = (send: SignInEmailSend) =>
  Effect.succeed(send).pipe(
    Effect.tap(recordRequestedSignInAttempt),
    Effect.bind("code", issueRequestedSignInCode),
    Effect.flatMap(({ sendMagicLink, email, code }) =>
      Effect.promise(async () =>
        sendMagicLink(
          Option.match(code, {
            onNone: () => email,
            onSome: (signInCode) => ({ ...email, code: signInCode }),
          })
        )
      )
    ),
    Effect.withSpan("WorkspaceAuth.sendSignInEmail")
  );

const signInCodeBodySchema = Schema.Struct({
  email: Schema.String,
  otp: Schema.String,
});

type AuthEndpointContext = {
  readonly path?: string;
  readonly body?: unknown;
  /** The HTTP request's headers; a server-side `auth.api` call may have none. */
  readonly headers?: Headers;
  readonly context: { readonly adapter: DBAdapter };
} | null;

/** The code sign-in a Better Auth database hook runs within, if any. */
const signInCodeRequest = (ctx: AuthEndpointContext) =>
  Option.fromNullishOr(ctx).pipe(
    Option.filter(({ path }) => path === "/sign-in/email-otp"),
    Option.flatMap(({ body, context }) =>
      Option.map(
        Schema.decodeUnknownOption(signInCodeBodySchema)(body),
        ({ email, otp }) => ({
          email,
          code: otp,
          verifications: context.adapter,
        })
      )
    )
  );

/**
 * A code sign-in takes its email's claim after Better Auth accepts the code
 * and before it creates the session. Losing to the link reads like any used
 * code.
 */
const claimSignInCodeSession = ({
  ctx,
}: {
  readonly ctx: AuthEndpointContext;
}) =>
  signInCodeRequest(ctx).pipe(
    Option.match({
      onNone: () => Effect.void,
      onSome: (request) =>
        claimSignInCode(request).pipe(
          Effect.catchTag("SignInEmailUsedError", () =>
            Effect.fail(makeInvalidSignInCodeError())
          )
        ),
    })
  );

/**
 * A code that Better Auth writes back after a wrong guess keeps its issue
 * time, so it never outranks a newer email's code.
 */
const dateRestoredSignInCode = ({
  verification,
  ctx,
}: {
  readonly verification: {
    readonly identifier: string;
    readonly expiresAt: Date;
  };
  readonly ctx: AuthEndpointContext;
}) =>
  signInCodeRequest(ctx).pipe(
    Option.map(({ email }) => dateSignInCodeRow({ email, row: verification })),
    Effect.transposeOption,
    Effect.map((dated) =>
      Option.getOrUndefined(
        Option.map(Option.flatten(dated), (data) => ({ data }))
      )
    )
  );

/**
 * Captures the sign-in locale for the session's account, when both
 * are known.
 */
const captureSessionLocale = ({
  session,
  ctx,
}: {
  readonly session: { readonly userId: string };
  readonly ctx: AuthEndpointContext;
}) =>
  Option.match(Option.fromNullishOr(decodeAccountId(session.userId)), {
    onNone: () => Effect.void,
    onSome: (accountId) =>
      Effect.flatMap(resolveSignInLocale(ctx), (locale) =>
        locale === undefined
          ? Effect.void
          : captureLocalePreference(accountId, locale)
      ),
  });

/**
 * Prepares a session before Better Auth stores it: a code sign-in takes its
 * claim first, the callback locale is captured, and the session keeps no IP
 * address or user agent.
 */
const prepareSession = <Session extends { readonly userId: string }>(request: {
  readonly session: Session;
  readonly ctx: AuthEndpointContext;
}) =>
  Effect.succeed(request).pipe(
    Effect.tap(claimSignInCodeSession),
    Effect.tap(captureSessionLocale),
    Effect.map(({ session, ctx }) => ({
      data: {
        ...session,
        ipAddress: null,
        userAgent: null,
        // Only session creation after a credential ceremony proves sign-in.
        // A token exchange, registration or ordinary refresh cannot mint it.
        signedInWithCredential: verifiedSignInPaths.has(ctx?.path ?? ""),
      },
    }))
  );

/**
 * Mirrors the signing-in device's analytics consent choice for the account
 * of the session Better Auth just created, in the banner language the choice
 * was saved in, else the sign-in callback locale. A session created without
 * a request cookie, such as a server-side one, mirrors nothing.
 */
const mirrorSessionAnalyticsConsent = ({
  session,
  ctx,
  config,
}: {
  readonly config: WorkspaceAuthConfig;
  readonly session: { readonly userId: string };
  readonly ctx: AuthEndpointContext;
}) => {
  const accountId = decodeAccountId(session.userId);
  const cookieHeader = ctx?.headers?.get("cookie");
  if (!accountId || !cookieHeader) return Effect.void;
  const requestLocale = callbackLocaleFromAuthContext(
    Option.getOrElse(decodeAuthContext(ctx), () => ({}))
  );
  return (
    requestLocale === undefined
      ? oauthCallbackLocale(ctx)
      : Effect.succeed(requestLocale)
  ).pipe(
    Effect.flatMap((locale) =>
      config.mirrorAnalyticsConsent({
        accountId,
        cookieHeader,
        locale: locale ?? defaultLocale,
      })
    ),
    Effect.asVoid
  );
};

type SignInEmailCompletion = {
  readonly status: true;
  readonly signInCode: boolean;
  readonly nextSignInEmailAt?: string;
  /** The email's sign-in attempt, for an email sent for the app callback. */
  readonly signInAttempt?: string;
};

/** Better Auth's credential sign-in response, minus its redirect field. */
const passwordSignInResponseSchema = Schema.Struct({
  token: Schema.String,
  url: Schema.optional(Schema.String),
  user: Schema.Unknown,
});

type PasswordSignInCompletion = typeof passwordSignInResponseSchema.Type & {
  readonly redirect: false;
};

type CompletedAuthRequest = {
  readonly path: string;
  readonly body?: { readonly metadata?: SignInEmail["metadata"] };
  readonly json: (
    body: SignInEmailCompletion | PasswordSignInCompletion
  ) => unknown;
  readonly context: { readonly returned?: unknown };
};

/**
 * Returns the sign-in code decision with the sign-in email response, so the
 * client shows the code step only for an email that carries a code, and,
 * while codes are on, when the address takes its next email. An email sent
 * for the app callback also returns its sign-in attempt, which the `/app/`
 * page asks about later. A password sign-in answers like a code sign-in,
 * without Better Auth's redirect instruction: the page continues through its
 * callback itself, and a reauthentication stays in its dialog.
 */
const completeAuthRequest = (ctx: CompletedAuthRequest) => {
  if (isAPIError(ctx.context.returned)) return undefined;
  if (ctx.path === "/sign-in/magic-link") {
    return ctx.json(signInEmailCompletion(ctx.body?.metadata));
  }
  if (ctx.path !== "/sign-in/email") return undefined;
  return Option.match(
    Schema.decodeUnknownOption(passwordSignInResponseSchema)(
      ctx.context.returned
    ),
    {
      onNone: () => undefined,
      onSome: (response) => ctx.json({ ...response, redirect: false }),
    }
  );
};

type PasskeyAssertion = Parameters<
  NonNullable<
    NonNullable<PasskeyOptions["authentication"]>["afterVerification"]
  >
>[0];

const passkeyOwnerSchema = Schema.Struct({ userId: Schema.String });

/** The account a verified passkey belongs to, if its row still exists. */
const passkeyOwner = ({ ctx, verification }: PasskeyAssertion) =>
  Effect.promise(() =>
    ctx.context.adapter.findOne({
      model: "passkey",
      where: [
        {
          field: "credentialID",
          value: verification.authenticationInfo.credentialID,
        },
      ],
    })
  ).pipe(
    Effect.map((row) =>
      Option.map(
        Schema.decodeUnknownOption(passkeyOwnerSchema)(row),
        ({ userId }) => userId
      )
    )
  );

/**
 * A passkey assertion from a browser that already holds a session confirms
 * that same customer, as the delete-account and stale-enrolment
 * reauthentication do: it must come from one of the session account's own
 * passkeys and carry user verification. Otherwise it fails before the
 * plugin creates a session, so the current session stays in place. Better
 * Auth already limits the options' `allowCredentials` to the session
 * account's passkeys; this check doesn't rely on the browser honouring it.
 * An anonymous assertion is an ordinary passkey sign-in.
 */
const confirmSessionPasskey = (assertion: PasskeyAssertion) =>
  Effect.promise(() => getSessionFromCtx(assertion.ctx)).pipe(
    Effect.map(Option.fromNullishOr),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (session) =>
          passkeyOwner(assertion).pipe(
            Effect.filterOrFail(
              (owner) => Option.contains(owner, session.user.id),
              makePasskeyAccountMismatchError
            ),
            Effect.filterOrFail(
              () => assertion.verification.authenticationInfo.userVerified,
              makePasskeyUserVerificationRequiredError
            ),
            Effect.asVoid
          ),
      })
    ),
    Effect.withSpan("WorkspaceAuth.confirmSessionPasskey")
  );

type PasskeyOptionsRequest = Parameters<
  Parameters<typeof createAuthMiddleware>[0]
>[0];

/**
 * Asks the browser for user verification on a reauthentication: options
 * requested with a session, which `confirmSessionPasskey` then requires.
 * Sign-in options keep the plugin's `preferred` setting.
 */
const requireReauthenticationUserVerification = (ctx: PasskeyOptionsRequest) =>
  Option.liftPredicate(ctx.context.returned, Predicate.isObject).pipe(
    Option.filter(
      (returned) =>
        ctx.path === "/passkey/generate-authenticate-options" &&
        !isAPIError(returned)
    ),
    Option.match({
      onNone: () => Effect.void,
      onSome: (returned) =>
        Effect.promise(() => getSessionFromCtx(ctx)).pipe(
          Effect.map(Option.fromNullishOr),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: () =>
                Effect.promise(async () =>
                  ctx.json({ ...returned, userVerification: "required" })
                ),
            })
          )
        ),
    })
  );

/** The Google sign-in rules, when this deployment signs in with Google. */
const googleUserValidation = (
  config: WorkspaceAuthConfig
): Pick<NonNullable<BetterAuthOptions["user"]>, "validateUserInfo"> =>
  config.googleSignIn === undefined
    ? {}
    : {
        validateUserInfo: (input) =>
          isGoogleSignIn(input.source)
            ? config.runEffect("account.google-sign-in.validate", {
                boundary: "route",
              })(
                decideGoogleUserInfo({
                  input,
                  reviewAccountCredentials: config.reviewAccountCredentials,
                }).pipe(Effect.provide(config.services))
              )
            : undefined,
      };

/**
 * Builds the Workspace Better Auth instance on top of the shared
 * connectionless options. The database adapter, secrets, dynamic host
 * allowlist, and lifecycle callbacks are the only runtime additions.
 */
export const makeWorkspaceAuth = (config: WorkspaceAuthConfig) => {
  const { runEffect, runEffectOrElse } = config;
  const baseURL = config.publicOrigin ?? {
    allowedHosts: [...config.allowedHosts],
    protocol: config.httpsOnly ? ("https" as const) : ("auto" as const),
  };

  // Resolved lazily: `sendMagicLink` runs only after the instance exists.
  // The sign-in request resolves the dynamic base URL for the direct call.
  const createSignInCode = (
    email: string,
    request: Request | undefined
  ): Promise<string> =>
    auth.api.createVerificationOTP({
      body: { email, type: "sign-in" },
      request,
      asResponse: false,
    });

  const auth = betterAuth({
    ...authOptions,
    advanced: {
      ...authOptions.advanced,
      ipAddress: {
        ipAddressHeaders: [
          ...(config.clientAddressHeaders ??
            authOptions.advanced.ipAddress.ipAddressHeaders),
        ],
      },
    },
    secrets: config.secrets,
    baseURL,
    // The hosts in `baseURL` are trusted already; the native app adds its
    // scheme, which its Expo client sends as `expo-origin`.
    trustedOrigins: [
      nativeAppOrigin,
      ...config.allowedHosts.map((host) => `https://${host}`),
      ...(!config.httpsOnly
        ? config.allowedHosts.map((host) => `http://${host}`)
        : []),
    ],
    database: config.database,
    socialProviders: googleSocialProviders(config.googleSignIn),
    account: {
      // A Google login links to an existing login only by its verified
      // address, under the `validateUserInfo` rules, and never changes its
      // email, name, or picture. Sign-ins never refresh stored tokens.
      accountLinking: {
        enabled: true,
        allowDifferentEmails: false,
        updateUserInfoOnLink: false,
      },
      updateAccountOnSignIn: false,
      storeAccountCookie: false,
    },
    logger: { disabled: true },
    onAPIError: {
      onError: (error) => {
        if (isAPIError(error) && error.statusCode < 500) return;

        void runEffect("account.auth.handler", { boundary: "route" })(
          Effect.logError("Better Auth request failed.", {
            code: "account.auth.handler",
          })
        ).catch(() => undefined);

        // Keep better-call from falling through to its raw error logger.
        throw new APIError("INTERNAL_SERVER_ERROR", {
          message: "Internal Server Error",
        });
      },
    },
    disabledPaths: [
      "/update-user",
      ...disabledPasswordPaths,
      ...disabledSocialAccountPaths,
      ...disabledSignInCodePaths,
      ...disabledCustomerAgentClientPaths,
    ],
    hooks: {
      before: createAuthMiddleware((ctx) =>
        runEffect("account.auth.guard", { boundary: "route" })(
          guardCustomerAgentScopes(ctx).pipe(
            Effect.andThen(
              guardAuthRequest({
                config,
                request: ctx,
                sessionUserId: async () =>
                  (await getSessionFromCtx(ctx))?.user.id ?? undefined,
              })
            ),
            Effect.provide(config.services)
          )
        )
      ),
      after: createAuthMiddleware(async (ctx) => {
        const { returned } = ctx.context;
        if (
          ctx.path === "/oauth2/token" &&
          isAPIError(returned) &&
          returned.statusCode === 503
        ) {
          await runEffect("account.agent-token.issue", { boundary: "route" })(
            Effect.logWarning("An agent was asked to retry its token request", {
              code: "account.agent-token.unavailable",
            })
          );
        }
        await recordEntryPackGiftSignIn(ctx, config);
        return (
          completeAuthRequest(ctx) ??
          (await runEffect("account.agent-consent.narrow", {
            boundary: "route",
          })(
            narrowCustomerAgentTokensOnConsent(ctx).pipe(
              Effect.provide(config.services)
            )
          )) ??
          runEffect("account.passkey.reauthentication-options", {
            boundary: "route",
          })(requireReauthenticationUserVerification(ctx))
        );
      }),
    },
    plugins: [
      magicLink({
        ...betterAuthMagicLinkOptions,
        sendMagicLink: (data, ctx) =>
          runEffect("account.sign-in-email.send", {
            boundary: "route",
          })(
            sendSignInEmail({
              sendMagicLink: config.sendMagicLink,
              email: { ...data, url: signInEmailLinkFor(data.url) },
              context: ctx?.context,
              createSignInCode: (email) =>
                createSignInCode(email, ctx?.request),
            }).pipe(Effect.provide(config.services))
          ),
      }),
      emailOTP({
        ...betterAuthSignInCodeOptions,
        // Codes are issued only with a magic link; this plugin's own send
        // endpoint is disabled.
        sendVerificationOTP: () => Promise.reject(new APIError("NOT_FOUND")),
      }),
      passkey({
        rpID: config.passkeyRelyingParty.rpID,
        rpName: authOptions.appName,
        origin: [...config.passkeyRelyingParty.origins],
        registration: {
          // Labels a passkey the client didn't name with its provider, such
          // as "Google Password Manager". Unknown and anonymous authenticators
          // stay unnamed, and the client shows a generic localized label.
          afterVerification: ({ verification }) => ({
            name: getAuthenticatorName(verification.registrationInfo?.aaguid),
          }),
        },
        authentication: {
          afterVerification: (assertion) =>
            runEffect("account.passkey.confirm-session", {
              boundary: "route",
            })(confirmSessionPasskey(assertion)),
        },
      }),
      ...makeCustomerAgentAuthorizationPlugins({
        resource: config.customerMcpResource,
        clientMetadataTransport: config.clientMetadataTransport,
        onClientResolutionFailed: (failure) =>
          runEffect("account.agent-client.resolve", { boundary: "route" })(
            Effect.logWarning(
              "An agent's client metadata couldn't be refreshed",
              failure
            )
          ),
      }),
      googleSignIn({ enabled: config.googleSignIn !== undefined }),
      nativeSignIn({
        appLinkOrigin: config.nativeAppLinkOrigin,
        runEffect: runEffect,
      }),
      signInAttempts(runEffect),
      // The native app's requests carry no browser `Origin`: the plugin takes
      // it from `expo-origin`, and a magic link the app started returns to
      // the app scheme with the session cookie.
      expo(),
      // Better Auth requires `nextCookies` to be the last plugin: it forwards
      // Set-Cookie headers into the Next.js cookie store for Server Action
      // `auth.api` calls and defers RSC-only session refreshes.
      ...(config.cookiePlugin ? [config.cookiePlugin] : []),
    ],
    databaseHooks: {
      session: {
        create: {
          before: (session, ctx) =>
            runEffect("account.auth.capture-locale", {
              boundary: "route",
            })(
              prepareSession({ session, ctx }).pipe(
                Effect.provide(config.services)
              )
            ),
          // A failed mirror is logged and never fails the sign-in; the next
          // hydration of the session mirrors the choice again.
          after: (session, ctx) =>
            runEffectOrElse("account.auth.mirror-analytics-consent", {
              boundary: "route",
              failureCode: "analytics-consent.sign-in-mirror-failed",
              orElse: () => undefined,
            })(
              mirrorSessionAnalyticsConsent({ session, ctx, config }).pipe(
                Effect.provide(config.services)
              )
            ),
        },
      },
      // Workspace keeps no provider token: an OAuth account row holds only
      // the provider account's subject.
      account: {
        create: {
          before: async (account) => ({
            data: withoutProviderTokens(account, "create"),
          }),
        },
        update: {
          before: async (account) => ({
            data: withoutProviderTokens(account, "update"),
          }),
        },
      },
      verification: {
        create: {
          before: (verification, ctx) =>
            runEffect("account.sign-in-code.date", {
              boundary: "route",
            })(dateRestoredSignInCode({ verification, ctx })),
        },
      },
      user: {
        create: {
          // The durable customer account is created before its login, so no
          // login exists without one; Better Auth keeps the id returned here.
          // A sign-in request supplies the id generator; a server-side
          // creation has no request, so it must pass the id itself. A login
          // insert that fails afterwards leaves an unused account that the
          // auth cleanup cron tombstones a day later.
          //
          // The locale preference is part of the user insert, so no account
          // exists without one. A server-side creation supplies it; otherwise
          // it comes from the initiating site locale in the callback URL, else
          // the app's locale header, else the site default.
          before: (user, ctx) =>
            runEffect("account.customer-account.create", {
              boundary: "route",
            })(
              Effect.gen(function* () {
                const accountId = decodeAccountId(
                  user.id ?? ctx?.context.generateId({ model: "user" }) ?? ""
                );
                if (!accountId) {
                  return yield* new CreatingAccountIdInvalidError();
                }
                const records = yield* LoginLifecycleRecords;
                yield* records.createCustomerAccount(accountId);
                const locale =
                  Predicate.isString(user.locale) && isLocale(user.locale)
                    ? user.locale
                    : ((yield* resolveSignInLocale(ctx)) ?? defaultLocale);
                return { data: { ...user, id: accountId, locale } };
              }).pipe(Effect.provide(config.services))
            ),
        },
        update: {
          before: dateFirstVerifiedSignIn,
          // A failure is logged and never fails the sign-in; the account
          // then keeps the date it was provisioned.
          after: async (user) => {
            const accountId = decodeAccountId(user.id);
            if (!accountId) return;
            await runEffectOrElse("account.customer-account.date", {
              boundary: "route",
              failureCode: "account.customer-account.date-failed",
              orElse: () => undefined,
            })(
              Effect.flatMap(LoginLifecycleRecords, (records) =>
                records.dateAccountFromLogin(accountId)
              ).pipe(Effect.provide(config.services))
            );
          },
        },
      },
    },
    user: {
      ...authOptions.user,
      // Configured only with Google sign-in: Better Auth then validates
      // every new login, and refuses one created outside an endpoint
      // context. Only Google identities are decided; every other method
      // passes without building the hook capabilities.
      ...googleUserValidation(config),
      deleteUser: {
        ...authOptions.user?.deleteUser,
        enabled: true,
        beforeDelete: (user) =>
          runEffect("account.deletion.provider-expiration", {
            boundary: "task",
          })(
            Effect.gen(function* () {
              const accountId = decodeAccountId(user.id);
              if (!accountId) {
                return yield* new DeletingAccountIdInvalidError();
              }
              yield* config.deleteAccount(accountId).pipe(
                Effect.catchIf(
                  (error) =>
                    Predicate.isTagged(
                      error,
                      "ReviewAccountDeletionRefusedError"
                    ),
                  () => Effect.fail(makeReviewAccountDeletionRefusedError())
                )
              );
            })
          ),
      },
    },
  });
  return auth;
};
