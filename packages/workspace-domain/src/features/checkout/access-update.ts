import type { OrderFulfillmentState } from "../order/order";
import type { CheckoutStatusKind } from "./checkout-status-kind";

/**
 * The state of the new access details a finished booking gets when it moves.
 * `pending`: on their way; `failed`: not getting through, so the customer is
 * warned and staff have to look.
 */
export type AccessUpdate = "pending" | "failed";

/**
 * A finished booking's fulfillment state follows its latest access email, so
 * anything but `fulfilled` means new access details are outstanding. Workspace
 * passes `failed` when they are not getting through although no send failed,
 * such as a refused door code or a delivery that is overdue.
 */
export const getAccessUpdate = ({
  finished,
  fulfillment,
  failed = false,
}: {
  readonly finished: boolean;
  readonly fulfillment: OrderFulfillmentState;
  readonly failed?: boolean;
}): AccessUpdate | undefined => {
  if (!finished || fulfillment === "fulfilled") return undefined;
  return failed || fulfillment === "failed" ? "failed" : "pending";
};

/**
 * The access update of an order as its customer sees it. Workspace reports
 * `failed` as the fulfillment status of one that is not getting through.
 */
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
