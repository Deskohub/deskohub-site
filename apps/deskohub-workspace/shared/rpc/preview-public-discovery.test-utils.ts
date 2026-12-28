import { expect } from "bun:test";
import { toAgentToolMoney } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-money";
import { checkAvailabilityResultSchema } from "@deskohub/workspace-domain/features/agent-tools/check-availability.schema";
import { getQuoteResultSchema } from "@deskohub/workspace-domain/features/agent-tools/get-quote.schema";
import { listOfferingsResultSchema } from "@deskohub/workspace-domain/features/agent-tools/list-offerings.schema";
import { buildCoworkReservationQuote } from "@deskohub/workspace-domain/features/checkout/reservation-quote-cowork";
import { getShareableSelectionPath } from "@deskohub/workspace-domain/features/reservation/selection-path";
import type { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { discoveryTools } from "@deskohub/workspace-ports";
import {
  Client,
  type FetchLike,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Effect, Schema } from "effect";
import {
  exchangeRequest,
  exchangeResponse,
  exchangeResponseHeaders,
} from "./edge-gateway-forward.server";
import type { PreviewFrontendSession } from "./preview-frontend-session";
import { previewCaller } from "./preview-frontend-startup.test-utils";

type SendMcp = (request: Request) => Promise<Response>;

const decodeOfferings = Schema.decodeUnknownSync(listOfferingsResultSchema);
const decodeAvailability = Schema.decodeUnknownSync(
  checkAvailabilityResultSchema
);
const decodeQuote = Schema.decodeUnknownSync(getQuoteResultSchema);

export const previewMcpUrl = (origin: string) => new URL("/api/mcp", origin);

/** Check the deployment and refuse ambient credentials before the chosen
 * transport sends an anonymous request or adds the customer's grant. */
export const createPreviewMcpFetch = (
  origin: string,
  send: SendMcp
): FetchLike => {
  const mcpUrl = previewMcpUrl(origin);
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== mcpUrl.href) {
      throw new Error("Unexpected MCP request URL");
    }
    if (request.headers.has("authorization") || request.headers.has("cookie")) {
      throw new Error("Preview MCP transport refuses ambient credentials");
    }
    return send(request);
  };
};

export const withPreviewMcpClient = <A>(
  origin: string,
  fetch: FetchLike,
  run: (mcpClient: Client, signal: AbortSignal) => Promise<A>
) => {
  const mcpUrl = previewMcpUrl(origin);
  return Effect.tryPromise(async (signal) => {
    const mcpClient = new Client(
      { name: "dhw", version: "0.0.0-preview-test" },
      { versionNegotiation: { mode: "auto" } }
    );
    try {
      await mcpClient.connect(
        new StreamableHTTPClientTransport(mcpUrl, { fetch }),
        { signal }
      );
      return await run(mcpClient, signal);
    } finally {
      await mcpClient.close();
    }
  });
};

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
