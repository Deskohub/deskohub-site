import type { OrderFulfillmentState } from "../order/order";
import type { CheckoutStatusKind } from "./checkout-status-kind";

/**
 * The state of the new access details a finished booking gets when it moves.
 * `pending`: not delivered yet; `failed`: not delivered, awaiting a retry.
 */
export type AccessUpdate = "pending" | "failed";

/**
 * A finished booking's fulfillment state follows its latest access email, so
 * anything but `fulfilled` means new access details are outstanding.
 */
export const getAccessUpdate = ({
  finished,
  fulfillment,
}: {
  readonly finished: boolean;
  readonly fulfillment: OrderFulfillmentState;
}): AccessUpdate | undefined => {
  if (!finished || fulfillment === "fulfilled") return undefined;
  return fulfillment === "failed" ? "failed" : "pending";
};

/** The access update of an order as its customer sees it. */
export const getOrderAccessUpdate = ({
  status,
  fulfillmentStatus,
}: {
  readonly status: CheckoutStatusKind;
  readonly fulfillmentStatus?: OrderFulfillmentState;
}): AccessUpdate | undefined =>
  fulfillmentStatus &&
  getAccessUpdate({
    finished: status === "fulfilled",
    fulfillment: fulfillmentStatus,
  });
