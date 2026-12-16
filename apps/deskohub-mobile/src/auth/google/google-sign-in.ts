import { Effect, Option, Schema } from "effect";
import { webSignInPath } from "../native-handoff-request";

/**
 * Google sign-in, shared by the native app and the `/app/` web bundle. The
 * Workspace says whether it offers Google at all; the web page then asks
 * Better Auth for Google's authorization URL and leaves for it, and Google
 * brings the browser back to the sign-in page with the site's session
 * cookie set. The native app only opens that page in its in-app auth
 * session, so the session comes back through the usual handoff.
 */

/** Where the Workspace says whether Google sign-in is offered. */
export const googleSignInStatusPath = "/api/auth/google/status";

const googleSignInStatus = Schema.Struct({ enabled: Schema.Boolean });
const decodeGoogleSignInStatus = Schema.decodeUnknownOption(googleSignInStatus);

/** The `fetch` a status read goes through: the platform's own. */
export type StatusFetch = (
  input: string,
  init: { readonly signal: AbortSignal; readonly method: "GET" }
) => Promise<{ readonly ok: boolean; json(): Promise<unknown> }>;

/**
 * Whether the Workspace at `origin` offers Google sign-in. Anything but a
 * clear `{ enabled: true }`, including a failed request or an older server
 * without the endpoint, hides the option.
 */
export const readGoogleSignInEnabled = (
  fetchStatus: StatusFetch,
  origin: string
): Effect.Effect<boolean> =>
  Effect.tryPromise((signal) =>
    fetchStatus(`${origin}${googleSignInStatusPath}`, {
      signal,
      method: "GET",
    }).then((response) => (response.ok ? response.json() : undefined))
  ).pipe(
    Effect.map((body) =>
      Option.exists(decodeGoogleSignInStatus(body), (status) => status.enabled)
    ),
    Effect.orElseSucceed(() => false),
    Effect.withSpan("GoogleSignIn.readEnabled")
  );

/** The only host a Google sign-in may send the browser to. */
export const googleAuthorizationHost = "accounts.google.com";

/**
 * The authorization URL Better Auth answered, if it is Google's own: HTTPS
 * on `accounts.google.com`, without a port or credentials. Anything else is
 * refused, so a tampered answer can't send the customer elsewhere.
 */
export const googleAuthorizationUrl = (
  value: unknown
): Option.Option<string> => {
  if (typeof value !== "string") return Option.none();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return Option.none();
  }
  return url.protocol === "https:" &&
    url.hostname === googleAuthorizationHost &&
    url.port === "" &&
    url.username === "" &&
    url.password === ""
    ? Option.some(url.toString())
    : Option.none();
};

/**
 * The search parameter that marks a sign-in page address as Google's way
 * back, success or failure. Better Auth adds `error` (and maybe
 * `error_description`) on a failure.
 */
export const googleReturnParam = "google";
const googleReturnValue = "return";

/**
 * Where Google sends the browser back to, on success and on failure: this
 * same sign-in page, on the site's own origin.
 */
export const googleCallbackUrl = `${webSignInPath}?${googleReturnParam}=${googleReturnValue}`;

/** The parameters a Google return carries; stripped from the address bar. */
const googleReturnParams = [
  googleReturnParam,
  "error",
  "error_description",
] as const;

/** The current address without Google's return marker and error, for `replaceState`. */
export const withoutGoogleReturnParams = (href: string): string => {
  const url = new URL(href);
  for (const name of googleReturnParams) url.searchParams.delete(name);
  return `${url.pathname}${url.search}${url.hash}`;
};

/** What the sign-in page arrived with from Google. */
export type GoogleReturn =
  | { readonly kind: "signed-in" }
  /** The customer declined at Google: a calm note, not an error. */
  | { readonly kind: "cancelled" }
  | { readonly kind: "failed" };

// Google's and Better Auth's names for a customer who declined.
const cancelledErrors = new Set(["access_denied", "consent_required"]);

/** Route params, as Expo Router hands them to a screen. */
type RouteParams = Readonly<
  Record<string, string | ReadonlyArray<string> | undefined>
>;

/**
 * Reads the sign-in route's params for a Google return that reached the
 * native app as an App Link (see `resumeGoogleSignIn`).
 */
export const readGoogleReturnParams = (
  params: RouteParams
): Option.Option<GoogleReturn> => {
  const search = new URLSearchParams();
  for (const name of [googleReturnParam, "error"]) {
    const value = params[name];
    for (const one of typeof value === "string" ? [value] : (value ?? [])) {
      search.append(name, one);
    }
  }
  return readGoogleReturn(search);
};

/**
 * Reads a sign-in page address for a Google return. Only the address marks
 * it; the page still checks its own record of the attempt
 * (`takeGoogleReturn`) before trusting it.
 */
export const readGoogleReturn = (
  search: URLSearchParams
): Option.Option<GoogleReturn> => {
  const marks = search.getAll(googleReturnParam);
  if (marks.length !== 1 || marks[0] !== googleReturnValue) {
    return Option.none();
  }
  const errors = search.getAll("error");
  if (errors.length === 0) return Option.some({ kind: "signed-in" });
  return Option.some(
    errors.length === 1 && cancelledErrors.has(errors[0] ?? "")
      ? { kind: "cancelled" }
      : { kind: "failed" }
  );
};
