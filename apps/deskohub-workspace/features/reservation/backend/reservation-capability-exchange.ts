import { localeCookieName } from "@deskohub/i18n/locale-routing";
import { setLocaleCookie } from "@deskohub/i18n/next";
import { exchangeCapability } from "@deskohub/workspace-backend/features/reservation/backend/exchange-capability";
import {
  CapabilityExchange,
  CapabilityExchangeRejected,
} from "@deskohub/workspace-rpc";
import { Effect, Schema } from "effect";
import { type NextRequest, NextResponse } from "next/server";
import type { EmailLinkKind } from "@/features/email-links/email-link-kind";
import {
  opensEmailLinkAsPage,
  redirectToBrokenEmailLinkPage,
  redirectToEmailLinkUnavailablePage,
} from "@/features/email-links/email-link-problem-response";
import type { Locale } from "@/features/i18n";
import { unlimitedAccessTokenQueryParam } from "@/features/passes/unlimited-access";
import {
  reservationAccessTokenQueryParam,
  reservationInvitationTokenQueryParam,
} from "@/features/reservation/reservation-access-token";
import { hasSignedClaimsEncoding } from "@/shared/backend/signed-claims";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { publicUrl } from "@/shared/deployment/public-origin";
import { capabilitiesBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  withWorkspaceRpcClient,
  workspaceRpcCaller,
} from "@/shared/rpc/workspace-rpc-client.server";
import { markPrivateResponse } from "@/shared/utils/private-response";
import {
  parseCanonicalReservationAccessUrl,
  parseCanonicalReservationInvoiceUrl,
  parseCanonicalReservationStatusUrl,
} from "./canonical-reservation-url";
import { findOutdatedReservationLinkCookies } from "./outdated-reservation-link-cookies";

const exchangeQueries = [
  [reservationAccessTokenQueryParam, "reservation-access"],
  [reservationInvitationTokenQueryParam, "invitation"],
  [unlimitedAccessTokenQueryParam, "unlimited-pass"],
] as const;

/** What the link opens, as its address alone says it. */
const linkKind = ({ nextUrl }: NextRequest): EmailLinkKind => {
  if (nextUrl.searchParams.has(reservationInvitationTokenQueryParam)) {
    return "invitation";
  }
  if (nextUrl.searchParams.has(unlimitedAccessTokenQueryParam)) return "pass";
  return nextUrl.pathname.includes("/reservation/invoice/")
    ? "invoice"
    : "booking";
};

const bareNotFound = () =>
  markPrivateResponse(new NextResponse(null, { status: 404 }));

export const exchangeReservationCapability = (
  request: NextRequest,
  locale: Locale
): Promise<NextResponse> =>
  Effect.gen(function* () {
    const url = request.nextUrl.clone();
    const tokens = exchangeQueries.flatMap(([param, kind]) =>
      url.searchParams.getAll(param).map((token) => ({ param, kind, token }))
    );
    const [candidate, duplicate] = tokens;
    if (!candidate || duplicate || !hasSignedClaimsEncoding(candidate.token)) {
      return yield* new CapabilityExchangeRejected();
    }
    const { param, kind, token } = candidate;
    url.searchParams.delete(param);

    const path = `${url.pathname}${url.search}`;
    const orderId =
      parseCanonicalReservationAccessUrl(path, locale) ??
      (kind === "reservation-access"
        ? (parseCanonicalReservationStatusUrl(path, locale) ??
          parseCanonicalReservationInvoiceUrl(path, locale))
        : undefined);
    const input = yield* Schema.decodeUnknownEffect(CapabilityExchange)({
      kind,
      token,
      orderId,
      locale,
    }).pipe(Effect.mapError(() => new CapabilityExchangeRejected()));
    const { transport, preview } = yield* capabilitiesBackend;
    const { expiresAt, keepForSeconds, ...cookie } = yield* transport ===
    "local"
      ? exchangeCapability(input)
      : withWorkspaceRpcClient(
          { ...workspaceRpcCaller(request), locale },
          preview,
          (client) => client.exchange(input)
        );

    url.searchParams.delete("x-vercel-protection-bypass");
    url.searchParams.delete("x-vercel-set-bypass-cookie");
    const response = NextResponse.redirect(
      publicUrl(`${url.pathname}${url.search}`, request.url)
    );
    for (const name of findOutdatedReservationLinkCookies(
      request.cookies.getAll(),
      cookie.name
    )) {
      response.cookies.set({ ...cookie, name, value: "", maxAge: 0 });
    }
    response.cookies.set({
      ...cookie,
      ...(keepForSeconds === undefined
        ? { expires: expiresAt === undefined ? undefined : new Date(expiresAt) }
        : {
            maxAge: keepForSeconds,
            expires: new Date(Date.now() + keepForSeconds * 1000),
          }),
    });
    setLocaleCookie(response, localeCookieName, locale);
    return markPrivateResponse(response);
  }).pipe(
    Effect.catchTag("CapabilityExchangeRejected", () =>
      Effect.sync(() =>
        opensEmailLinkAsPage(request)
          ? redirectToBrokenEmailLinkPage(request, locale, linkKind(request))
          : bareNotFound()
      )
    ),
    // Any other failure says nothing about the link, which may be fine.
    runWorkspaceEffectOrElse("reservation.access.exchange", {
      boundary: "route",
      failureCode: "reservation_link_exchange_unavailable",
      orElse: () =>
        opensEmailLinkAsPage(request)
          ? redirectToEmailLinkUnavailablePage(request, locale)
          : bareNotFound(),
    })
  );
