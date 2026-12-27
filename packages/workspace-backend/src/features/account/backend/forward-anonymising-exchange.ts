import type {
  HttpExchangeRequest,
  PersonAnonymisationRequest,
} from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import {
  type ExchangeForwarding,
  forwardExchange,
} from "../../../shared/edge-gateway/forward-exchange";
import { captureRequestedAnonymisation } from "./requested-person-anonymisation";

/**
 * Forwards an exchange that may delete an account or withdraw its analytics
 * consent, and answers the anonymisation it requested, whatever status the
 * handler answers: the deletion or withdrawal already happened.
 */
export const forwardAnonymisingExchange = Effect.fnUntraced(function* (
  exchange: typeof HttpExchangeRequest.Type,
  { handler, ...forwarding }: ExchangeForwarding
) {
  let personAnonymisation: typeof PersonAnonymisationRequest.Type | undefined;
  const response = yield* forwardExchange(exchange, {
    ...forwarding,
    handler: async (request) => {
      const captured = await captureRequestedAnonymisation(() =>
        handler(request)
      );
      personAnonymisation = captured.personAnonymisation;
      return captured.result;
    },
  });
  return { ...response, ...(personAnonymisation && { personAnonymisation }) };
});
