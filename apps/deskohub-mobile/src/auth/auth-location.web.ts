import { Option } from "effect";
import { type AuthCallback, parseAuthCallbackParams } from "./auth-callback";
import {
  type GoogleReturn,
  readGoogleReturn,
  withoutGoogleReturnParams,
} from "./google/google-sign-in";
import {
  type TakenGoogleReturn,
  takeGoogleReturn,
} from "./google/google-sign-in-attempt";
import {
  type NativeSignInStart,
  readNativeHandoffRequest,
  readNativeSignInStart,
  withoutCallbackCredentials,
  withoutNativeRequestParams,
} from "./native-handoff-request";
import {
  loadNativeHandoffRequest,
  saveNativeHandoffRequest,
} from "./web-native-request-store";

let capturedCallback: AuthCallback = { kind: "invalid" };
let capturedStart: Option.Option<NativeSignInStart> = Option.none();
let capturedGoogleReturn: Option.Option<TakenGoogleReturn> = Option.none();

/**
 * Takes Google's way back to this page, if this tab started that attempt
 * for the app request it has now.
 */
const takeReturn = (googleReturn: GoogleReturn) => {
  const now = Date.now();
  const nativeState = Option.getOrUndefined(
    Option.map(loadNativeHandoffRequest(now), (request) => request.state)
  );
  capturedGoogleReturn = takeGoogleReturn(googleReturn, nativeState, now);
};

const searchValues = (search: URLSearchParams) => {
  const values: Record<string, ReadonlyArray<string>> = {};
  for (const name of new Set(search.keys())) values[name] = search.getAll(name);
  return values;
};

/**
 * Takes sign-in secrets out of the address bar before the router, BotID or
 * any other script reads it. A callback's token, code and state are kept in
 * memory for the callback page; a native sign-in request moves to
 * `localStorage`. Runs once, from the root layout's module.
 */
export const prepareAuthLocation = (): void => {
  const { location, history } = globalThis;
  if (location === undefined || history === undefined) return;
  const search = new URLSearchParams(location.search);
  if (location.pathname.endsWith("/auth/callback")) {
    capturedCallback = parseAuthCallbackParams(searchValues(search));
    history.replaceState(
      history.state,
      "",
      withoutCallbackCredentials(location.href)
    );
    return;
  }
  if (!location.pathname.endsWith("/sign-in")) {
    // No other route reads a credential, but a link that was cut off may
    // still hold one.
    if (search.size > 0) {
      history.replaceState(
        history.state,
        "",
        withoutCallbackCredentials(location.href)
      );
    }
    return;
  }
  if (search.has("native")) {
    const request = readNativeHandoffRequest(search, location.origin);
    Option.map(request, (found) => saveNativeHandoffRequest(found, Date.now()));
    // Another method starts at once only for a valid request that signs in
    // afresh: a reauthentication keeps to the account's email.
    capturedStart = Option.exists(request, (found) => !found.reauthenticate)
      ? readNativeSignInStart(search)
      : Option.none();
    history.replaceState(
      history.state,
      "",
      withoutNativeRequestParams(location.href)
    );
    return;
  }
  const googleReturn = readGoogleReturn(search);
  if (Option.isSome(googleReturn)) {
    takeReturn(googleReturn.value);
    history.replaceState(
      history.state,
      "",
      withoutGoogleReturnParams(location.href)
    );
  }
};

/** The callback this page load arrived with. */
export const capturedAuthCallback = (): AuthCallback => capturedCallback;

/** The sign-in method the app asked this page load to start at once. */
export const capturedNativeSignInStart = (): Option.Option<NativeSignInStart> =>
  capturedStart;

/**
 * Google's way back this page load arrived with, from an attempt this tab
 * started; none for any other page load.
 */
export const capturedGoogleSignInReturn =
  (): Option.Option<TakenGoogleReturn> => capturedGoogleReturn;
