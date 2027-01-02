import { Option, Schema } from "effect";
import { NextResponse } from "next/server";
import {
  emailLinkUnavailablePage,
  emailLinkUnavailableReasons,
} from "@/features/email-links/email-link-problem-response";
import { getLocalizedParamsDecoder } from "@/features/i18n/server/route-params";

const decodeParams = getLocalizedParamsDecoder({
  reason: Schema.Literals(emailLinkUnavailableReasons),
});

/** Where a link from our email leads while we can't check it. */
export const GET = async (
  _request: Request,
  { params }: RouteContext<"/[locale]/link-unavailable/[reason]">
) =>
  Option.match(decodeParams(await params), {
    onNone: () => new NextResponse(null, { status: 404 }),
    onSome: ({ locale, reason }) => emailLinkUnavailablePage(locale, reason),
  });
