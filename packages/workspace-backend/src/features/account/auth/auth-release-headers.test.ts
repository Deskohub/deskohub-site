import { expect, test } from "bun:test";
import { Caller } from "@deskohub/workspace-rpc";
import { Effect, Layer, Option } from "effect";
import { unusedWorkspaceDatabase } from "../../../db/recording-database.test-utils";
import { onlyReleased } from "../../feature-flags/backend/fixed-release-switches.test-utils";
import {
  authReleaseHeaders,
  isPasskeyReleased,
  isSignInCodeReleased,
} from "./auth-release-headers";

const releases = async (
  pathname: string,
  switches: ReturnType<typeof onlyReleased>
) => {
  const headers = new Headers(
    (
      await Effect.runPromise(
        authReleaseHeaders(pathname).pipe(
          Effect.provide([
            switches,
            unusedWorkspaceDatabase,
            Layer.succeed(Caller, {
              correlationId: crypto.randomUUID(),
              locale: "cs-CZ",
              clientAddress: Option.none(),
              userAgent: Option.none(),
            }),
          ])
        )
      )
    ).map(([name, value]): [string, string] => [name, value])
  );
  return {
    passkey: isPasskeyReleased(headers),
    signInCode: isSignInCodeReleased(headers),
  };
};

const bothReleased = onlyReleased("login_passkeys", "login_email_code");

test.each([
  [
    "/api/auth/passkey/generate-register-options",
    { passkey: true, signInCode: false },
  ],
  [
    "/api/auth/passkey/verify-registration",
    { passkey: true, signInCode: false },
  ],
  ["/api/auth/sign-in/magic-link", { passkey: false, signInCode: true }],
  ["/api/auth/get-session", { passkey: false, signInCode: false }],
])("carries only the open releases %s reads", async (pathname, open) => {
  expect(await releases(pathname, bothReleased)).toEqual(open);
  expect(await releases(pathname, onlyReleased())).toEqual({
    passkey: false,
    signInCode: false,
  });
});
