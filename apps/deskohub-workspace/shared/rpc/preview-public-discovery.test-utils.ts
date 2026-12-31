import { expect } from "bun:test";
import { toAgentToolMoney } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-money";
import { checkAvailabilityResultSchema } from "@deskohub/workspace-domain/features/agent-tools/check-availability.schema";
import { getQuoteResultSchema } from "@deskohub/workspace-domain/features/agent-tools/get-quote.schema";
import { listOfferingsResultSchema } from "@deskohub/workspace-domain/features/agent-tools/list-offerings.schema";
import { buildCoworkReservationQuote } from "@deskohub/workspace-domain/features/checkout/reservation-quote-cowork";
import { getShareableSelectionPath } from "@deskohub/workspace-domain/features/reservation/selection-path";
import type { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { discoveryTools } from "@deskohub/workspace-ports";
import type { Client } from "@modelcontextprotocol/client";
import { Effect, Schema } from "effect";
import {
  exchangeRequest,
  exchangeResponse,
  exchangeResponseHeaders,
} from "./edge-gateway-forward.server";
import type { PreviewFrontendSession } from "./preview-frontend-session";
import { previewCaller } from "./preview-frontend-startup.test-utils";
import {
  createPreviewMcpFetch,
  previewMcpUrl,
  withPreviewMcpClient,
} from "./preview-mcp-client.test-utils";

type SendMcp = Parameters<typeof createPreviewMcpFetch>[1];

const decodeOfferings = Schema.decodeUnknownSync(listOfferingsResultSchema);
const decodeAvailability = Schema.decodeUnknownSync(
  checkAvailabilityResultSchema
);
const decodeQuote = Schema.decodeUnknownSync(getQuoteResultSchema);

const withPublicMcpClient = <A>(
  origin: string,
  send: SendMcp,
  run: (mcpClient: Client, signal: AbortSignal) => Promise<A>
) => withPreviewMcpClient(origin, createPreviewMcpFetch(origin, send), run);

/** Inspect the API directly and exercise the real frontend route on PostgreSQL. */
export const previewPublicDiscovery = (
  session: PreviewFrontendSession,
  origin: string
) => ({
  inspect: () =>
    session.withClient(previewCaller, (client) =>
      Effect.gen(function* () {
        const mcpUrl = previewMcpUrl(origin);
        const discovery = yield* withPublicMcpClient(
          origin,
          async (request) => {
            const result = await Effect.runPromise(
              exchangeRequest(request, "agent-tools").pipe(
                Effect.flatMap((exchange) => client.forward(exchange))
              ),
              { signal: request.signal }
            );
            return exchangeResponse(
              request,
              result.status,
              exchangeResponseHeaders(result.headers),
              result.body
            );
          },
          async (mcpClient, signal) => {
            const { tools } = await mcpClient.listTools({}, { signal });
            return { serverVersion: mcpClient.getServerVersion(), tools };
          }
        );

        const challengeExchange = yield* exchangeRequest(
          new Request(mcpUrl, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "list_my_reservations", arguments: {} },
            }),
          }),
          "agent-tools"
        );
        const challengeResponse = yield* client.forward(challengeExchange);
        return { ...discovery, challengeResponse };
      })
    ),
  exerciseTools: (date: typeof plainDateStringSchema.Type, send: SendMcp) =>
    Effect.gen(function* () {
      const locale = "en-US";
      const openSpaceSelection = {
        kind: "cowork" as const,
        entryTier: "open-space" as const,
        coffee: false,
        date,
      };
      const expectedQuote =
        yield* buildCoworkReservationQuote(openSpaceSelection);
      const { expectedPrice, undiscountedPrice } = expectedQuote.payment;
      const expectedAvailabilityUrl = new URL(
        getShareableSelectionPath({
          kind: "cowork",
          entryTier: "open-space",
          date,
        }),
        origin
      ).toString();
      const expectedQuoteUrl = new URL(
        getShareableSelectionPath(openSpaceSelection),
        origin
      ).toString();
      const coworkArguments = {
        family: "cowork",
        tier: "open-space",
        date,
        locale,
      };

      return yield* withPublicMcpClient(
        origin,
        send,
        async (mcpClient, signal) => {
          const serverVersion = mcpClient.getServerVersion();
          expect(serverVersion?.name).toBe("dh-workspace");
          expect(serverVersion?.websiteUrl).toBe(origin);

          const offeringsReply = await mcpClient.callTool(
            { name: discoveryTools.offerings, arguments: { locale } },
            { signal }
          );
          expect(offeringsReply.isError).toBeFalsy();
          const offerings = decodeOfferings(offeringsReply.structuredContent);
          expect(
            offerings.business.opening_hours.trim().length
          ).toBeGreaterThan(0);
          expect(offerings.offerings).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                family: "cowork",
                tier: "open-space",
                price: toAgentToolMoney(undiscountedPrice),
              }),
            ])
          );
          expect(
            offerings.offerings.every(
              (offering) => new URL(offering.reservation_url).origin === origin
            )
          ).toBe(true);

          const availabilityReply = await mcpClient.callTool(
            { name: discoveryTools.availability, arguments: coworkArguments },
            { signal }
          );
          expect(availabilityReply.isError).toBeFalsy();
          const availability = decodeAvailability(
            availabilityReply.structuredContent
          );
          expect(availability.family).toBe("cowork");
          expect(availability.available).toBe(true);
          expect(availability.days).toEqual([
            {
              date,
              available: true,
              offers: [
                {
                  tier: "open-space",
                  available: true,
                  workstation_required: false,
                },
              ],
            },
          ]);
          expect(availability.reservation_url).toBe(expectedAvailabilityUrl);

          const quoteReply = await mcpClient.callTool(
            { name: discoveryTools.quote, arguments: coworkArguments },
            { signal }
          );
          expect(quoteReply.isError).toBeFalsy();
          const quote = decodeQuote(quoteReply.structuredContent);
          expect(quote.family).toBe("cowork");
          expect(quote.total).toEqual(toAgentToolMoney(expectedPrice));
          expect(quote.regular_price).toEqual(
            toAgentToolMoney(undiscountedPrice)
          );
          expect(quote.discount).toEqual({
            amount: 0,
            currency: expectedPrice.currency,
          });
          expect(quote.reservation_url).toBe(expectedQuoteUrl);

          return quote.total;
        }
      );
    }),
});
