import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import type { WorkspaceReservationRow } from "../../../../db/schema";
import { isOrderBoundPayState } from "./pay-state-contract";

type PricedOrder = { readonly quote: object };

/** Whether a prepaid entry covers the order's stay, leaving only add-ons. */
export const isEntryPackFunded = ({ quote }: PricedOrder) =>
  "entryPack" in quote && quote.entryPack !== undefined;

/**
 * The payment methods an order takes besides the card page, for every surface
 * that offers one and for the submission that accepts it. Release switches,
 * the account's own cards and a pending price review are decided apart.
 *
 * - `qr`: only the first payment of an order its customer booked, in CZK. An
 *   Entry pack's add-ons and an order paid again stay on the card page.
 * - `savedCard`: not for an order an agent booked, nor while a payment of the
 *   order is under way.
 */
export const getOrderPaymentMethods = ({
  reservation,
  state,
  total,
}: {
  readonly reservation: Pick<
    WorkspaceReservationRow,
    "activePaymentAttemptId" | "agentClientId"
  >;
  readonly state: PricedOrder & Parameters<typeof isOrderBoundPayState>[0];
  readonly total: Money;
}) => {
  const paysAgain = isOrderBoundPayState(state);
  const isChargeable = !reservation.agentClientId && total.value > 0;
  return {
    qr:
      isChargeable &&
      !paysAgain &&
      !isEntryPackFunded(state) &&
      total.currency === "CZK",
    savedCard:
      isChargeable && (paysAgain || !reservation.activePaymentAttemptId),
  };
};

/**
 * The account whose saved cards may pay for the order: its author's, while
 * the order takes one and no price review is pending. Release switches are
 * decided apart.
 */
export const getSavedCardPayer = ({
  reservation,
  state,
}: {
  readonly reservation: Parameters<
    typeof getOrderPaymentMethods
  >[0]["reservation"] &
    Pick<WorkspaceReservationRow, "authorAccountId">;
  readonly state: Parameters<typeof getOrderPaymentMethods>[0]["state"] & {
    readonly acceptedTotal: Money;
    readonly changedKeys?: object;
  };
}) =>
  !state.changedKeys &&
  getOrderPaymentMethods({ reservation, state, total: state.acceptedTotal })
    .savedCard
    ? (reservation.authorAccountId ?? undefined)
    : undefined;
