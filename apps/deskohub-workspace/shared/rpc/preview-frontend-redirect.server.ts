import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { PreviewPublicOrigin } from "@deskohub/workspace-cloud-run/preview-generation";
import { reservationStatusPath } from "@deskohub/workspace-domain/features/reservation/routes";
import { withOrigin } from "@deskohub/workspace-domain/shared/deployment/public-origin";
import { Effect, Option, Schema } from "effect";
import {
  activeScopedPreviewRequest,
  failPreviewBackend,
  type WorkspacePreviewBinding,
} from "./workspace-backend-preview.server";

export interface ScopedPreviewRedirect {
  readonly origin: URL;
  readonly binding: WorkspacePreviewBinding;
}

const isPreviewOrigin = Schema.is(PreviewPublicOrigin);

/**
 * The verified deployment origin and binding of an active unmounted preview
 * frontend request scope, or `Option.none()` outside a scoped request.
 *
 * Fails closed with `PreviewBackendUnavailable("authorization")` whenever a
 * scope is inactive/closed, a binding does not match the active scope, or an
 * installed binding is presented outside a scope.
 */
export const activeScopedPreviewRedirect = Effect.fn(
  "previewFrontend.activeScopedRedirect"
)(function* (expectedBinding?: WorkspacePreviewBinding) {
  const scoped = yield* activeScopedPreviewRequest();
  if (scoped === undefined) {
    if (expectedBinding && Object.hasOwn(expectedBinding, "installed")) {
      return yield* failPreviewBackend({ reason: "authorization" });
    }
    return Option.none<ScopedPreviewRedirect>();
  }
  if (
    !isPreviewOrigin(scoped.publicOrigin) ||
    (expectedBinding !== undefined && expectedBinding !== scoped.binding)
  ) {
    return yield* failPreviewBackend({ reason: "authorization" });
  }
  return Option.some<ScopedPreviewRedirect>({
    origin: new URL(scoped.publicOrigin),
    binding: scoped.binding,
  });
});

/**
 * Reservation status redirect target on an active scoped preview deployment
 * origin, without ambient host settings or preview protection bypass parameters.
 */
export const scopedReservationStatusUrl = (
  origin: URL,
  input: {
    readonly locale: SupportedLocale;
    readonly orderId: string;
    readonly outcome?: string | undefined;
  }
): URL => {
  const url = new URL(
    `/${input.locale}${reservationStatusPath}/${encodeURIComponent(input.orderId)}`,
    origin
  );
  if (input.outcome && input.outcome !== "unknown") {
    url.searchParams.set("outcome", input.outcome);
  }
  return withOrigin(url, origin);
};
