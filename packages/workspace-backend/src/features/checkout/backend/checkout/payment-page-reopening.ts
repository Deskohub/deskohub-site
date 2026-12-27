import { currentPreciseInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect } from "effect";
import type { WorkspaceReservation } from "../../../reservation/backend/workspace-reservation.repository";
import type { PaymentAttempt } from "../repositories/payment-attempt.repository";
import { PaymentPageProviderStatus } from "./payment-page-provider-status";
import {
  decidePaymentPageReopening,
  getPaymentPageToReopen,
} from "./reusable-payment-attempt";

/**
 * The attempt's stored payment page while it may be handed out again, or why
 * it's closed. Asks the provider once, and only about a page that is still
 * open locally. Every path that hands out or offers a stored page decides
 * here, so none returns a page the provider already closed.
 */
export const findReopenablePaymentPage = Effect.fn(
  "checkout.findReopenablePaymentPage"
)(function* (input: {
  readonly attempt: PaymentAttempt;
  readonly reservation: Pick<WorkspaceReservation, "correlationId">;
  /** When the page closes locally; the abandonment cutoff when absent. */
  readonly cutoff?: Temporal.Instant;
}) {
  const { attempt, cutoff, reservation } = input;
  const providerStatus = yield* PaymentPageProviderStatus;
  const page = getPaymentPageToReopen(
    attempt,
    yield* currentPreciseInstant,
    cutoff
  );
  if ("closed" in page) return page;

  const observation = yield* providerStatus.observe({ attempt, reservation });
  const decision = decidePaymentPageReopening(
    attempt,
    yield* currentPreciseInstant,
    observation,
    cutoff
  );
  return decision === "open" ? page : { closed: decision };
});
