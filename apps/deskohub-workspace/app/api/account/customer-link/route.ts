import { Effect } from "effect";
import { NextResponse } from "next/server";
import { customerLinkWithTransport } from "@/features/account/backend/account-transport.server";
import { baseLocale } from "@/features/i18n";
import {
  defineWorkspaceRoute,
  WorkspaceRouteFailure,
} from "@/shared/backend/workspace-route";

/**
 * GET /api/account/customer-link
 *
 * Returns the signed-in account's opaque Dotypos customer ID so the browser
 * can attach it to the consented PostHog person. Only identifiers leave this
 * route.
 */
export const GET = defineWorkspaceRoute(
  {
    operation: "accountCustomerLink",
    cancellation: "interrupt-on-disconnect",
    caller: "client",
  },
  () =>
    customerLinkWithTransport(baseLocale).pipe(
      Effect.map((link) =>
        NextResponse.json(link, {
          headers: { "Cache-Control": "private, no-store" },
        })
      ),
      Effect.mapError(
        (cause) =>
          new WorkspaceRouteFailure({
            statusCode: 503,
            publicMessage: "The account customer link is unavailable.",
            cause,
          })
      )
    )
);
