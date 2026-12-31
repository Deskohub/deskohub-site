import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import { getSessionCookie } from "better-auth/cookies";
import { Effect } from "effect";
import { connection } from "next/server";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { activeScopedPreviewRequest } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { currentAdministratorAccess } from "../backend/current-administrator";
import { administratorAccessLayer } from "./administrator-access-layer.server";

/**
 * How long a page load waits for the installed preview API's administrator
 * check before hiding the header entry.
 */
const currentAccountAdministratorDeadline = "3 seconds";

const readCurrentAccountAdministrator = Effect.gen(function* () {
  const scoped = yield* activeScopedPreviewRequest();
  if (scoped === undefined) {
    return yield* currentAdministratorAccess.pipe(
      Effect.map((access) => access.kind === "administrator"),
      Effect.provide(administratorAccessLayer)
    );
  }
  // The customer caller forwards only the session cookie; without one there
  // is no account to ask about.
  const caller = RequestCaller.customer(
    yield* currentRequestHeaders,
    baseLocale
  );
  if (
    caller.cookie === undefined ||
    !getSessionCookie(new Headers({ cookie: caller.cookie }))
  ) {
    return false;
  }
  const access = yield* withWorkspaceRpcClient(
    caller,
    scoped.binding,
    (client) => client.currentAdministrationAccess(),
    "protected-reservation",
    currentAccountAdministratorDeadline
  );
  return access === "administrator";
});

/**
 * Whether the current request may enter the administration, by the same
 * {@link currentAdministratorAccess} decision the administration guards use.
 * Re-reads the session and the grant on every request, so a revoked grant
 * takes effect on the next page load. Inside an installed preview request
 * scope, the check asks that deployment's API instead of the website's own
 * session and grant stores and never falls back locally. Any failure reads as
 * not an administrator.
 */
export const isCurrentAccountAdministrator = async (): Promise<boolean> => {
  await connection();

  return readCurrentAccountAdministrator.pipe(
    runWorkspaceEffectOrElse("administrators.current-account", {
      boundary: "page",
      failureCode: "administrator_check_unavailable",
      orElse: () => false,
    })
  );
};
