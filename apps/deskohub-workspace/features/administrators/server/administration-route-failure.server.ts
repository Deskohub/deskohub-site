import "server-only";

import {
  CallerAuthenticationUnavailable,
  CallerForbidden,
  CallerUnauthenticated,
} from "@deskohub/workspace-rpc";
import { Match } from "effect";
import type { WorkspaceRouteFailure } from "@/shared/backend/workspace-route";

// The paired API refused the caller or couldn't check them, or the request may
// no longer reach that API. The website's own guard answers all of these alike.
export const installedAdministrationRouteFailure = (
  notFound: (cause: unknown) => WorkspaceRouteFailure,
  otherwise: (cause: unknown) => WorkspaceRouteFailure
) =>
  Match.type<unknown>().pipe(
    Match.whenOr(
      Match.instanceOf(CallerUnauthenticated),
      Match.instanceOf(CallerForbidden),
      Match.instanceOf(CallerAuthenticationUnavailable),
      { _tag: "PreviewBackendUnavailable", reason: "authorization" },
      notFound
    ),
    Match.orElse(otherwise)
  );
