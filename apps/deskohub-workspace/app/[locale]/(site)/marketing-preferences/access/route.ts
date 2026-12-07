import { Effect, Option } from "effect";
import { NextResponse } from "next/server";
import { getLocalizedParamsDecoder } from "@/features/i18n/server/route-params";
import { MarketingManagementCookies } from "@/features/legal/backend/marketing-management-cookies.service";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { publicUrl } from "@/shared/deployment/public-origin";

type MarketingPreferencesAccessRouteContext = {
  readonly params: Promise<{ readonly locale: string }>;
};

const decodeRouteParams = getLocalizedParamsDecoder({});
const canonicalMarketingTokenPattern = /^[A-Za-z0-9_-]{43}$/;

const isCanonicalMarketingToken = (
  value: string | undefined
): value is string => {
  if (!value || !canonicalMarketingTokenPattern.test(value)) return false;

  const decoded = Buffer.from(value, "base64url");
  return decoded.byteLength === 32 && decoded.toString("base64url") === value;
};

const privateHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
} as const;

const getLocale = async (
  params: MarketingPreferencesAccessRouteContext["params"]
) => Option.getOrUndefined(decodeRouteParams(await params))?.locale;

const invalidRouteResponse = () =>
  new NextResponse(null, { headers: privateHeaders, status: 404 });

const redirectToLegal = (request: Request, locale: string) => {
  const response = NextResponse.redirect(
    publicUrl(`/${locale}/account/legal`, request.url),
    303
  );
  response.headers.set("Cache-Control", privateHeaders["Cache-Control"]);
  response.headers.set("Referrer-Policy", privateHeaders["Referrer-Policy"]);
  return response;
};

export async function GET(
  request: Request,
  { params }: MarketingPreferencesAccessRouteContext
) {
  const locale = await getLocale(params);
  if (!locale) return invalidRouteResponse();

  const tokenValues = new URL(request.url).searchParams.getAll("token");
  const rawToken = tokenValues.length === 1 ? tokenValues[0] : undefined;
  await Effect.flatMap(MarketingManagementCookies, (marketingCookies) =>
    marketingCookies.setPending(
      isCanonicalMarketingToken(rawToken) ? rawToken : "invalid"
    )
  ).pipe(
    Effect.provide(MarketingManagementCookies.Default),
    runWorkspaceEffect("legal.marketing-preferences.access", {
      boundary: "route",
    })
  );

  return redirectToLegal(request, locale);
}

export async function HEAD(
  request: Request,
  { params }: MarketingPreferencesAccessRouteContext
) {
  const locale = await getLocale(params);
  if (!locale) return invalidRouteResponse();

  return redirectToLegal(request, locale);
}
