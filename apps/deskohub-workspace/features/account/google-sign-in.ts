"use client";

import { Option, Schema } from "effect";
import {
  getAccountSignInPath,
  getSignInDestination,
  type SignInPurpose,
} from "@/features/account/routes";
import type { Locale } from "@/features/i18n";
import { leaveDocument } from "@/shared/browser/document-navigation";
import { parseSameOriginPath } from "@/shared/utils/same-origin-path";

export const googleSignInStatusPath = "/api/auth/google/status";
export const googleSignInPath = "/api/auth/sign-in/social";
const googleAuthCallbackParam = "googleAuth";

const GOOGLE_AUTHORIZATION_HOSTNAME = "accounts.google.com";

const googleStatusResponseSchema = Schema.Struct({
  enabled: Schema.Boolean,
});
const decodeGoogleStatusResponse = Schema.decodeUnknownOption(
  googleStatusResponseSchema
);

const googleSignInResponseSchema = Schema.Struct({
  url: Schema.String,
});
const decodeGoogleSignInResponse = Schema.decodeUnknownOption(
  googleSignInResponseSchema
);

const googleSignInErrorBodySchema = Schema.Struct({
  code: Schema.optional(Schema.String),
});
const decodeGoogleSignInErrorBody = Schema.decodeUnknownOption(
  googleSignInErrorBodySchema
);

/** The visitor-facing reason a Google sign-in attempt did not finish. */
export type GoogleSignInFailure =
  /** BotID judged the request automated; continue in your own browser. */
  | "automated"
  /** The browser sent too many auth requests; try again shortly. */
  | "rate-limited"
  /** The Google account uses an external email instead of Gmail or Google Workspace. */
  | "email-not-authoritative"
  /** The Google account's email address is not verified with Google. */
  | "email-not-verified"
  | "failed";

type GoogleSignInResult = "redirecting" | "cancelled" | GoogleSignInFailure;

type GoogleSignInCallbackOutcome = "cancelled" | GoogleSignInFailure;

const cancelledCallbackErrors = new Set([
  "access_denied",
  "cancelled",
  "user_cancelled",
]);

const callbackParamsToRemove = [
  googleAuthCallbackParam,
  "error",
  "error_description",
] as const;

/**
 * Accepts only an HTTPS authorization URL on `accounts.google.com`, with no
 * custom port or userinfo. Anything else returns `undefined` so the browser
 * never navigates off Google's authorization host.
 */
export const parseGoogleAuthorizationUrl = (
  value: string | null | undefined
): string | undefined => {
  if (value === null || value === undefined || value.length === 0) {
    return undefined;
  }
  const parsed = URL.parse(value);
  if (
    parsed === null ||
    parsed.protocol !== "https:" ||
    parsed.hostname !== GOOGLE_AUTHORIZATION_HOSTNAME ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return undefined;
  }
  return parsed.href;
};

/**
 * Builds the same-origin sign-in path Better Auth returns to when Google
 * sign-in is cancelled or fails, keeping the visitor's locale, return
 * destination, and sign-in purpose.
 */
export const getGoogleErrorCallbackPath = ({
  locale,
  purpose,
  returnTo,
}: {
  readonly locale: Locale;
  readonly purpose?: SignInPurpose;
  readonly returnTo?: string;
}): string => {
  const validatedReturnTo = parseSameOriginPath(returnTo);
  const signInWithReturn = getAccountSignInPath(
    locale,
    validatedReturnTo,
    purpose
  );
  const fallbackSignIn = getAccountSignInPath(locale, undefined, purpose);
  const withMarker = (path: string) =>
    `${path}${path.includes("?") ? "&" : "?"}${googleAuthCallbackParam}=1`;

  return (
    parseSameOriginPath(withMarker(signInWithReturn)) ??
    withMarker(fallbackSignIn)
  );
};

/**
 * Interprets the query string Better Auth redirects back to after a cancelled
 * or failed Google sign-in callback.
 */
export const readGoogleSignInCallbackOutcome = (
  search: string
): GoogleSignInCallbackOutcome | undefined => {
  const params = new URLSearchParams(search);
  const normalizedError = params.get("error")?.trim().toLowerCase();

  if (normalizedError) {
    if (cancelledCallbackErrors.has(normalizedError)) return "cancelled";
    if (normalizedError === "google_email_not_authoritative") {
      return "email-not-authoritative";
    }
    if (
      normalizedError === "google_email_not_verified" ||
      normalizedError === "email_not_verified"
    ) {
      return "email-not-verified";
    }
    if (normalizedError === "bot_detected") return "automated";
    return "failed";
  }

  return params.has(googleAuthCallbackParam) ? "failed" : undefined;
};

/**
 * Strips Google OAuth callback error parameters from the current URL while
 * preserving `returnTo`, `for`, `notice`, and any other query parameters.
 */
export const clearGoogleSignInCallbackParams = (): void => {
  const currentWindow = globalThis.window;
  if (currentWindow === undefined) return;
  const { hash, pathname, search } = currentWindow.location;
  const params = new URLSearchParams(search);
  let changed = false;
  for (const param of callbackParamsToRemove) {
    if (!params.has(param)) continue;
    params.delete(param);
    changed = true;
  }
  if (!changed) return;
  const nextQuery = params.toString();
  const nextUrl = `${pathname}${nextQuery ? `?${nextQuery}` : ""}${hash}`;
  try {
    currentWindow.history.replaceState(
      currentWindow.history.state,
      "",
      nextUrl
    );
  } catch {
    // Ignore when history replacement is unavailable.
  }
};

const readJsonSafely = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
};

/**
 * Checks whether Google sign-in is enabled for this deployment. Any network,
 * HTTP, or schema failure reads as unavailable so the button stays hidden.
 */
export const loadGoogleSignInStatus = async ({
  signal,
}: {
  readonly signal?: AbortSignal;
} = {}): Promise<boolean> => {
  try {
    const response = await fetch(googleSignInStatusPath, {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
      signal,
    });
    if (!response.ok) return false;
    const decoded = decodeGoogleStatusResponse(await readJsonSafely(response));
    return Option.isSome(decoded) && decoded.value.enabled;
  } catch {
    return false;
  }
};

const isAbortFailure = (cause: unknown, signal: AbortSignal | undefined) =>
  signal?.aborted === true ||
  (cause instanceof DOMException && cause.name === "AbortError");

const readErrorFailure = async (
  response: Response
): Promise<GoogleSignInFailure> => {
  const decoded = decodeGoogleSignInErrorBody(await readJsonSafely(response));
  const code = Option.isSome(decoded) ? decoded.value.code : undefined;
  if (code === "BOT_DETECTED") return "automated";
  if (response.status === 429) return "rate-limited";
  return "failed";
};

/**
 * Starts Google OAuth sign-in through Better Auth with same-origin return and
 * error callback paths, verifies that the returned authorization URL stays on
 * `accounts.google.com`, and navigates the document there.
 */
export const signInWithGoogle = async ({
  locale,
  purpose,
  returnTo,
  signal,
}: {
  readonly locale: Locale;
  readonly purpose?: SignInPurpose;
  readonly returnTo?: string;
  readonly signal?: AbortSignal;
}): Promise<GoogleSignInResult> => {
  if (signal?.aborted) return "cancelled";

  const callbackURL = getSignInDestination(locale, returnTo);
  const errorCallbackURL = getGoogleErrorCallbackPath({
    locale,
    purpose,
    returnTo,
  });

  let response: Response;
  try {
    response = await fetch(googleSignInPath, {
      method: "POST",
      cache: "no-store",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        provider: "google",
        callbackURL,
        errorCallbackURL,
        disableRedirect: true,
      }),
      signal,
    });
  } catch (cause) {
    return isAbortFailure(cause, signal) ? "cancelled" : "failed";
  }

  if (signal?.aborted) return "cancelled";
  if (!response.ok) return readErrorFailure(response);

  const decoded = decodeGoogleSignInResponse(await readJsonSafely(response));
  if (signal?.aborted) return "cancelled";
  if (Option.isNone(decoded)) return "failed";

  const authorizedUrl = parseGoogleAuthorizationUrl(decoded.value.url);
  if (authorizedUrl === undefined) return "failed";

  return leaveDocument(authorizedUrl) ? "redirecting" : "failed";
};
