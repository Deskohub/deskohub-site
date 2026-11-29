import "server-only";

import {
  MarketingManagementCookies as Capability,
  MarketingManagementCookiesUnavailable,
} from "@deskohub/workspace-backend/features/legal/backend/marketing-management-cookies";
import { Effect, Layer } from "effect";
import { getRequestCookies } from "@/shared/backend/utils/request-cookies";

export { MarketingManagementCookiesUnavailable } from "@deskohub/workspace-backend/features/legal/backend/marketing-management-cookies";

export const marketingManagementCookieNames = {
  pending: "__Host-workspace-marketing-pending",
  session: "__Host-workspace-marketing",
} as const;

const commonCookieOptions = {
  httpOnly: true,
  path: "/",
  sameSite: "lax",
  secure: true,
} as const;
const cookieDeletionOptions = { ...commonCookieOptions, maxAge: 0 } as const;

/**
 * The e-mail-link management credentials the browser presents. `Default`
 * reads the browser's cookies; request cookies are acquired on each
 * operation, and only actions and routes may write.
 */
export class MarketingManagementCookies extends Capability {
  static Default = Layer.succeed(Capability, {
    read: getRequestCookies.pipe(
      Effect.map((store) => ({
        pending: store.get(marketingManagementCookieNames.pending)?.value,
        session: store.get(marketingManagementCookieNames.session)?.value,
      })),
      Effect.mapError(() => new MarketingManagementCookiesUnavailable())
    ),
    setPending: (rawToken) =>
      writeCookies((store) => {
        store.set(
          marketingManagementCookieNames.session,
          "",
          cookieDeletionOptions
        );
        store.set(marketingManagementCookieNames.pending, rawToken, {
          ...commonCookieOptions,
          maxAge: 10 * 60,
        });
      }),
    setSession: ({ token, expiresAt }) =>
      writeCookies((store) => {
        store.set(
          marketingManagementCookieNames.pending,
          "",
          cookieDeletionOptions
        );
        store.set(marketingManagementCookieNames.session, token, {
          ...commonCookieOptions,
          expires: expiresAt,
        });
      }),
    clear: writeCookies((store) => {
      store.set(
        marketingManagementCookieNames.pending,
        "",
        cookieDeletionOptions
      );
      store.set(
        marketingManagementCookieNames.session,
        "",
        cookieDeletionOptions
      );
    }),
  });
}

function writeCookies(
  write: (store: Effect.Success<typeof getRequestCookies>) => void
) {
  return getRequestCookies.pipe(
    Effect.mapError(() => new MarketingManagementCookiesUnavailable()),
    Effect.flatMap((store) =>
      Effect.try({
        try: () => write(store),
        catch: () => new MarketingManagementCookiesUnavailable(),
      })
    )
  );
}
