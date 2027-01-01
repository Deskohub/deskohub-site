import { createHash } from "node:crypto";
import type { BetterAuthOptions } from "better-auth";
import { reviewAccountPasswordLength } from "./review-account-credentials";

/**
 * Session windows fixed by the security contract: a 30-day rolling lifetime,
 * an at-most-daily refresh age, and a 10-minute freshness requirement for
 * destructive actions. Cookie caching stays disabled so logout, deletion, and
 * server-side revocation act on the next authoritative request.
 */
const betterAuthSessionOptions = {
  expiresIn: 60 * 60 * 24 * 30,
  updateAge: 60 * 60 * 24,
  freshAge: 60 * 10,
  cookieCache: {
    enabled: false,
  },
  storeSessionInDatabase: true,
  additionalFields: {
    signedInWithCredential: { type: "boolean", required: false, input: false },
  },
} as const;

/**
 * SHA-256 in unpadded base64url: the digest Better Auth's `"hashed"` storage
 * mode writes. The magic-link token goes through it before the verification
 * identifier is hashed again, so the stored identifier of a sent link can be
 * recomputed from its token.
 */
export const digestVerificationKey = async (value: string) =>
  createHash("sha256").update(value).digest("base64url");

/**
 * Magic links expire after ten minutes, are consumed atomically on first use,
 * and store only a hash in the verification table. Both magic-link endpoints
 * allow five requests per client IP per ten minutes.
 */
export const betterAuthMagicLinkOptions = {
  expiresIn: 600,
  storeToken: { type: "custom-hasher", hash: digestVerificationKey },
  rateLimit: {
    window: 600,
    max: 5,
  },
} as const;

/**
 * The six-digit sign-in code sent with the magic link lives as long as the
 * link and is stored only as a hash. Five wrong attempts burn it. Its
 * sign-in endpoint allows ten requests per client IP per ten minutes.
 */
export const betterAuthSignInCodeOptions = {
  otpLength: 6,
  expiresIn: betterAuthMagicLinkOptions.expiresIn,
  allowedAttempts: 5,
  storeOTP: "hashed",
  rateLimit: {
    window: 600,
    max: 10,
  },
} as const;

/**
 * While sign-in codes are on, one email address receives at most five
 * sign-in emails per rolling hour, whatever IP addresses ask.
 */
export const signInEmailLimit = {
  window: 60 * 60,
  max: 5,
} as const;

/**
 * Password sign-in serves only app-directory review logins. It allows ten
 * requests per client IP per ten minutes, like code sign-in.
 */
const betterAuthPasswordSignInRateLimit = {
  "/sign-in/email": { window: 600, max: 10 },
} as const;

/**
 * Per-IP limits on the passkey endpoints, in line with the sign-in limits.
 * Option generation runs on every sign-in page visit (the email field's
 * passkey autofill), so it allows more requests than the ceremonies that
 * verify or change credentials. No window exceeds the magic-link window the
 * cleanup cron keeps rate-limit rows for.
 */
const betterAuthPasskeyRateLimits = {
  "/passkey/generate-authenticate-options": { window: 600, max: 30 },
  "/passkey/verify-authentication": { window: 600, max: 10 },
  "/passkey/generate-register-options": { window: 600, max: 10 },
  "/passkey/verify-registration": { window: 600, max: 10 },
  "/passkey/update-passkey": { window: 600, max: 20 },
  "/passkey/delete-passkey": { window: 600, max: 20 },
} as const;

/**
 * Per-IP limits on the native app's sign-in handoff, in line with code
 * sign-in. Minting needs a fresh browser session; redeeming needs the app's
 * PKCE verifier.
 */
const betterAuthNativeHandoffRateLimits = {
  "/native-handoff/mint": { window: 600, max: 10 },
  "/native-handoff/exchange": { window: 600, max: 10 },
} as const;

/**
 * Per-IP limit on sign-in attempt statuses: the `/app/` page asks every five
 * seconds while it waits, and again each time it comes back into view.
 */
const betterAuthSignInAttemptRateLimit = {
  "/sign-in-attempt/status": { window: 60, max: 30 },
} as const;

/**
 * Per-IP limits on Google sign-in, in line with code sign-in: starting one
 * stores an OAuth state row, and each callback exchanges a code with Google.
 */
const betterAuthGoogleSignInRateLimits = {
  "/sign-in/social": { window: 600, max: 10 },
  "/callback/google": { window: 600, max: 10 },
} as const;

/**
 * Connectionless Better Auth options shared between schema generation and the
 * runtime instance. The runtime singleton adds the database adapter, dynamic
 * `baseURL`, secrets, plugins, and lifecycle hooks on top of this object.
 */
export const authOptions = {
  appName: "Deskohub Workspace",
  user: {
    additionalFields: {
      deletionRequestedAt: {
        type: "date",
        required: false,
        input: false,
      },
      // The customer's saved locale preference (en-US or cs-CZ, enforced by
      // a CHECK constraint). Null until account creation seeds it or a
      // sign-in captures it; never defaulted. Server-owned, so clients
      // cannot set it.
      locale: {
        type: "string",
        required: false,
        input: false,
      },
    },
    deleteUser: {
      enabled: true,
    },
  },
  session: betterAuthSessionOptions,
  verification: {
    storeIdentifier: "hashed",
  },
  // Only for app-directory review logins: the `/sign-in/email` guard refuses
  // every other address, and nobody can sign up, reset, or change a password.
  emailAndPassword: {
    enabled: true,
    disableSignUp: true,
    autoSignIn: false,
    minPasswordLength: reviewAccountPasswordLength.min,
    maxPasswordLength: reviewAccountPasswordLength.max,
  },
  rateLimit: {
    enabled: true,
    storage: "database",
    customRules: {
      // Exact normalized paths only. The OAuth plugins serve discovery
      // outside the auth base path, after Better Auth runs its limiter.
      "/get-session": false,
      "/.well-known/oauth-authorization-server/api/auth": false,
      "/.well-known/oauth-authorization-server": false,
      "/.well-known/oauth-protected-resource": false,
      "/.well-known/oauth-protected-resource/api/mcp": false,
      ...betterAuthPasswordSignInRateLimit,
      ...betterAuthPasskeyRateLimits,
      ...betterAuthNativeHandoffRateLimits,
      ...betterAuthSignInAttemptRateLimit,
      ...betterAuthGoogleSignInRateLimits,
    },
  },
  advanced: {
    crossSubDomainCookies: {
      enabled: false,
    },
    defaultCookieAttributes: {
      sameSite: "lax",
      path: "/",
    },
    ipAddress: {
      ipAddressHeaders: ["x-vercel-forwarded-for"],
    },
    disableCSRFCheck: false,
    disableOriginCheck: false,
    trustedProxyHeaders: false,
    // Session reads load the user in the same query, so a signed-in
    // request resolves its session, account, and locale preference in one
    // lookup.
    database: {
      joins: true,
    },
  },
} satisfies BetterAuthOptions;
