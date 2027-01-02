import { NextResponse } from "next/server";
import { answerCutEmailLink } from "@/features/email-links/cut-email-link";

/**
 * Answers a request to a path no API route serves with a JSON error, so an
 * agent or other API client gets a parseable body instead of the HTML 404
 * page. More specific `/api` routes take precedence over this catch-all.
 */
const apiRouteNotFound = (request: Request) =>
  NextResponse.json(
    {
      error: `No API endpoint serves ${request.method.toUpperCase()} ${new URL(request.url).pathname}.`,
      code: "not_found",
      hint: "See /llms.txt for the documented API and MCP endpoints.",
    },
    { status: 404 }
  );

/** A person gets here with an email's link that was cut off in its path. */
export const GET = (request: Request) =>
  answerCutEmailLink(request) ?? apiRouteNotFound(request);

export {
  apiRouteNotFound as DELETE,
  apiRouteNotFound as HEAD,
  apiRouteNotFound as OPTIONS,
  apiRouteNotFound as PATCH,
  apiRouteNotFound as POST,
  apiRouteNotFound as PUT,
};
