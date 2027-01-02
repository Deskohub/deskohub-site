import {
  namesMediaType,
  preferredMediaType,
} from "@deskohub/workspace-domain/shared/utils/media-type-negotiation";
import { Struct } from "effect";
import { NextResponse } from "next/server";
import { cookieStoreFromHeader } from "posthog-node";
import { type Locale, m } from "@/features/i18n";
import { resolveWorkspaceLocale } from "@/features/i18n/locale-resolution";
import { getLocalizedPagePath } from "@/features/i18n/page-path";
import { publicUrl } from "@/shared/deployment/public-origin";
import { markPrivateResponse } from "@/shared/utils/private-response";
import type { EmailLinkKind } from "./email-link-kind";

/**
 * Whether a person's browser opened the address as a page. Programs, mail
 * scanners and scripts, which don't name and prefer HTML in `Accept`, keep
 * the bare answer.
 */
export const opensEmailLinkAsPage = ({
  headers,
  method,
}: Pick<Request, "headers" | "method">) =>
  method === "GET" &&
  namesMediaType(headers, "text/html") &&
  preferredMediaType(headers, [
    "application/json",
    "text/html",
    "text/markdown",
  ]) === "text/html";

const redirectToPage = (request: Pick<Request, "url">, path: string) =>
  markPrivateResponse(NextResponse.redirect(publicUrl(path, request.url), 303));

/**
 * Sends the person to the page about a link that doesn't work, which answers
 * 404. Only the kind of link goes along, so neither the link nor its token
 * reaches the next address.
 */
export const redirectToBrokenEmailLinkPage = (
  request: Pick<Request, "url">,
  locale: Locale,
  kind: EmailLinkKind
) =>
  redirectToPage(
    request,
    getLocalizedPagePath(locale, "/[locale]/link-problem/[kind]", { kind })
  );

/** Why a link that may be fine can't open, with the status its page answers. */
const unavailableStatuses = { busy: 429, outage: 503 } as const;

type EmailLinkUnavailableReason = keyof typeof unavailableStatuses;

export const emailLinkUnavailableReasons = Struct.keys(unavailableStatuses);

/**
 * Sends the person to the page about a link that may be fine while we can't
 * check it. The link stays out of that address, so nothing there can send it
 * again: the page asks for the email's link to be opened once more.
 */
export const redirectToEmailLinkUnavailablePage = (
  request: Pick<Request, "url">,
  locale: Locale,
  reason: EmailLinkUnavailableReason = "outage"
) =>
  redirectToPage(
    request,
    getLocalizedPagePath(locale, "/[locale]/link-unavailable/[reason]", {
      reason,
    })
  );

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/**
 * The page for a link that may be fine while we can't check it. Next can't
 * give a rendered page a 429 or 503.
 */
export const emailLinkUnavailablePage = (
  locale: Locale,
  reason: EmailLinkUnavailableReason
) => {
  const title = escapeHtml(m.emailLinkUnavailableTitle({}, { locale }));
  const body = escapeHtml(m.emailLinkUnavailableBody({}, { locale }));
  const contact = escapeHtml(m.landingFooterContactCta({}, { locale }));
  const contactPath = getLocalizedPagePath(locale, "/[locale]/contact");

  return markPrivateResponse(
    new NextResponse(
      `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title} | Deskohub Workspace</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;background:#f4f1ea;color:#00024f;font:400 1.125rem/1.75 system-ui,sans-serif;hyphens:auto;overflow-wrap:break-word}
header{background:#00024f;padding:1.25rem 1rem;text-align:center}
header a{color:#fff;font-weight:700;text-decoration:none}
main{flex:1;display:grid;grid-template-columns:minmax(0,36rem);place-content:center;padding:4rem 1rem;text-align:center}
h1{margin:0;font-size:clamp(2rem,6vw,3rem);line-height:1.15;text-wrap:balance}
p{margin:1.25rem 0 0;color:#4d4e83}
nav{display:flex;flex-wrap:wrap;justify-content:center;gap:.75rem;margin-top:2rem}
nav a{min-width:0;max-width:100%;border:1px solid #00024f;border-radius:999px;padding:.625rem 1.5rem;background:#00024f;color:#fff;font-size:1rem;font-weight:600;text-decoration:none}
a:focus-visible{outline:3px solid #b83b06;outline-offset:3px}
</style>
</head>
<body>
<header><a href="/${locale}">Deskohub Workspace</a></header>
<main><div>
<h1>${title}</h1>
<p>${body}</p>
<nav><a href="${contactPath}">${contact}</a></nav>
</div></main>
</body>
</html>`,
      {
        status: unavailableStatuses[reason],
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy":
            "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          "Retry-After": "60",
          "X-Robots-Tag": "noindex",
        },
      }
    )
  );
};

/**
 * The language of a link whose address may not name one. `pagePath` is a page
 * the link names, which does.
 */
export const resolveEmailLinkLocale = (
  { headers }: Pick<Request, "headers">,
  pagePath?: string
) =>
  resolveWorkspaceLocale(
    {
      pathname: pagePath,
      cookies: cookieStoreFromHeader(headers.get("cookie") ?? ""),
      headers,
    },
    undefined
  );

/**
 * `response` as a person sees it: one that carries no page, such as the JSON
 * of a refused link, becomes one of ours. A redirect stays.
 */
export const answerEmailLinkAsPage = (
  request: Pick<Request, "url">,
  response: Response,
  locale: Locale,
  kind: EmailLinkKind
) => {
  if (response.status >= 300 && response.status < 400) return response;
  if (response.status === 429) {
    return redirectToEmailLinkUnavailablePage(request, locale, "busy");
  }
  return response.status >= 500
    ? redirectToEmailLinkUnavailablePage(request, locale)
    : redirectToBrokenEmailLinkPage(request, locale, kind);
};
