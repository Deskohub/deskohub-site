import { Effect } from "effect";
import {
  PasskeyReleaseGate,
  SignInCodeReleaseGate,
} from "../backend/account-release-gates";
import {
  PasskeyReleaseGateForRun,
  SignInCodeReleaseGateForRun,
} from "../backend/account-release-gates-run";
import { decideReleaseForCaller } from "./caller-release";

/*
 * Better Auth's hooks see only the forwarded request, so the release
 * decisions they read travel on it as headers this process sets. A caller's
 * own copy of either never reaches them.
 */
const passkeyReleaseHeader = "x-deskohub-passkey-release";
const signInCodeReleaseHeader = "x-deskohub-sign-in-code-release";

const passkeyRegistrationPaths = new Set([
  "/api/auth/passkey/generate-register-options",
  "/api/auth/passkey/verify-registration",
]);
const signInEmailPath = "/api/auth/sign-in/magic-link";

const released = "open";

/** The release decisions Better Auth needs to serve `pathname`, as headers. */
export const authReleaseHeaders = Effect.fnUntraced(function* (
  pathname: string
) {
  const decisions: (readonly [string, boolean])[] = [];
  if (passkeyRegistrationPaths.has(pathname)) {
    const open = yield* decideReleaseForCaller(
      PasskeyReleaseGate.isOpen.pipe(Effect.provide(PasskeyReleaseGateForRun))
    );
    decisions.push([passkeyReleaseHeader, open]);
  }
  if (pathname === signInEmailPath) {
    const open = yield* decideReleaseForCaller(
      SignInCodeReleaseGate.isOpen.pipe(
        Effect.provide(SignInCodeReleaseGateForRun)
      )
    );
    decisions.push([signInCodeReleaseHeader, open]);
  }
  return decisions.flatMap(([name, open]) =>
    open ? [[name, released] as const] : []
  );
});

/** Whether the forwarded request may add a passkey. */
export const isPasskeyReleased = (headers: Headers | undefined) =>
  headers?.get(passkeyReleaseHeader) === released;

/** Whether the forwarded request's sign-in email may carry a code. */
export const isSignInCodeReleased = (headers: Headers | undefined) =>
  headers?.get(signInCodeReleaseHeader) === released;
